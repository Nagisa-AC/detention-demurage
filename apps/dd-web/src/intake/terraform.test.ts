import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

/** Account id returned by the local STS stub. The plan has no real AWS credentials. */
const portalAccountId = "123456789012";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const infra = path.join(repoRoot, "infra");
const planFile = path.join(os.tmpdir(), `dd-tf-${process.pid}.tfplan`);

type Change = {
  type: string;
  name: string;
  change: { after: Record<string, unknown> | null; after_unknown?: unknown };
};

let plan: { resource_changes?: Change[]; configuration?: PlanConfiguration };

beforeAll(async () => {
  const sts = await startSts(portalAccountId);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_ACCESS_KEY_ID: "testing",
    AWS_SECRET_ACCESS_KEY: "testing",
    AWS_REGION: "us-east-2",
    AWS_DEFAULT_REGION: "us-east-2",
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_ENDPOINT_URL_STS: sts.url,
    TF_IN_AUTOMATION: "1",
  };
  delete env.AWS_SESSION_TOKEN;
  delete env.AWS_PROFILE;
  try {
    await terraform(["init", "-backend=false", "-input=false", "-no-color"], env);
    await terraform(
      [
        "plan",
        "-lock=false",
        "-refresh=false",
        "-input=false",
        "-no-color",
        `-out=${planFile}`,
        "-var=bucket_name=dd-recovery-plan-test",
        "-var=upload_origin=https://detention-demurage.vercel.app",
        '-var=portal_upload_origins=["https://portal.example.com"]',
        "-var=vpc_id=vpc-0123456789abcdef0",
        "-var=subnet_id=subnet-0123456789abcdef0",
        "-var=ami_id=ami-0123456789abcdef0",
        "-var=portal_host=portal.example.com",
        "-var=portal_email_from=codes@example.com",
        "-var=sample_audit_from=audits@example.com",
        "-var=dispute_from=disputes@example.org",
      ],
      env,
    );
    const shown = await terraform(["show", "-json", planFile], env);
    plan = JSON.parse(shown) as { resource_changes?: Change[]; configuration?: PlanConfiguration };
  } finally {
    await closeServer(sts.server);
  }
}, 180_000);

describe("terraform plan", () => {
  it("keeps every rendered IAM policy within its AWS size limit, with the longest bucket name", () => {
    // AWS counts characters without whitespace: a user's inline policies together 2,048, a role's inline policies
    // together 10,240, a customer managed policy 6,144. The plan uses a short test bucket name, so each policy is
    // measured with the longest S3 bucket name (63 characters) in its place.
    const longest = "b".repeat(63);
    const size = (policy: unknown) => JSON.stringify(JSON.parse(String(policy))).replaceAll("dd-recovery-plan-test", longest).length;
    const changes = plan.resource_changes ?? [];
    const checked: string[] = [];
    for (const change of changes.filter((item) => item.type === "aws_iam_policy")) {
      expect(size(resource("aws_iam_policy", change.name).policy), `aws_iam_policy.${change.name}`).toBeLessThanOrEqual(6_144);
      checked.push(`aws_iam_policy.${change.name}`);
    }
    for (const user of changes.filter((item) => item.type === "aws_iam_user")) {
      const name = String(resource("aws_iam_user", user.name).name);
      const inline = changes
        .filter((item) => item.type === "aws_iam_user_policy" && resource("aws_iam_user_policy", item.name).user === name)
        .reduce((sum, item) => sum + size(resource("aws_iam_user_policy", item.name).policy), 0);
      expect(inline, `inline policies of user ${name}`).toBeLessThanOrEqual(2_048);
      checked.push(`user ${name}`);
    }
    // A role's inline policies name the role by an id known only at apply; the plan has one role with inline policies.
    expect(changes.filter((item) => item.type === "aws_iam_role").map((item) => item.name)).toEqual(["worker"]);
    const roleInline = changes
      .filter((item) => item.type === "aws_iam_role_policy")
      .reduce((sum, item) => sum + size(resource("aws_iam_role_policy", item.name).policy), 0);
    expect(roleInline, "inline policies of role worker").toBeLessThanOrEqual(10_240);
    checked.push("role worker");
    expect(checked.sort()).toEqual(["aws_iam_policy.dd_web", "role worker", "user dd-portal", "user dd-web"]);
  });

  it("expires incoming objects, their noncurrent versions, and incomplete multipart uploads", () => {
    const lifecycle = resource("aws_s3_bucket_lifecycle_configuration", "documents");
    const rule = (lifecycle.rule as Record<string, unknown>[]).find((item) => item.id === "incoming-expire") ?? {};
    expect(rule.id).toBe("incoming-expire");
    expect(rule.status).toBe("Enabled");
    expect(block(rule, "filter").prefix).toBe("incoming/");
    expect(block(rule, "expiration").days).toBe(1);
    expect(block(rule, "noncurrent_version_expiration").noncurrent_days).toBe(1);
    expect(block(rule, "abort_incomplete_multipart_upload").days_after_initiation).toBe(1);
  });

  it("expires portal uploads after seven days", () => {
    const lifecycle = resource("aws_s3_bucket_lifecycle_configuration", "documents");
    const rules = lifecycle.rule as Record<string, unknown>[];
    expect(rules.map((rule) => rule.id).sort()).toEqual(["incoming-expire", "samples-incoming-expire", "samples-kept-expire", "samples-reports-expire", "uploads-expire"]);
    const rule = rules.find((item) => item.id === "uploads-expire") ?? {};
    expect(block(rule, "filter").prefix).toBe("uploads/");
    expect(block(rule, "expiration").days).toBe(7);
  });

  it("allows the portal origins to POST and nothing else", () => {
    const cors = resource("aws_s3_bucket_cors_configuration", "documents");
    const rules = cors.cors_rule as Record<string, unknown>[];
    expect(rules).toHaveLength(2);
    const rule = corsRule(rules, "POST");
    expect(rule.allowed_origins).toEqual(["https://portal.example.com"]);
    expect(rule.allowed_methods).toEqual(["POST"]);
    expect(rule.allowed_headers ?? []).toEqual([]);
    expect(rule.expose_headers ?? []).toEqual([]);
    expect(JSON.stringify(rule)).not.toContain("*");
    const policy = String(resource("aws_s3_bucket_policy", "documents").policy);
    expect(policy).toContain("DenyUploadWithoutAes256");
    expect(policy).toContain("arn:aws:s3:::dd-recovery-plan-test/uploads/*");
  });

  it("allows one exact origin to PUT with the signed headers", () => {
    const cors = resource("aws_s3_bucket_cors_configuration", "documents");
    const rule = corsRule(cors.cors_rule as Record<string, unknown>[], "PUT");
    expect(rule.allowed_origins).toEqual(["https://detention-demurage.vercel.app"]);
    expect(rule.allowed_methods).toEqual(["PUT"]);
    expect(rule.allowed_headers).toEqual(["content-length", "content-type", "x-amz-checksum-sha256"]);
    expect(rule.max_age_seconds).toBe(3000);
    expect(rule.expose_headers ?? []).toEqual([]);
    const text = JSON.stringify(rule);
    expect(text).not.toContain("*");
    expect(text).not.toContain("GET");
    expect(text).not.toContain("POST");
    expect(text).not.toContain("DELETE");
  });

  it("keeps the bucket private, encrypted, versioned, and TLS-only", () => {
    const access = resource("aws_s3_bucket_public_access_block", "documents");
    expect(access.block_public_acls).toBe(true);
    expect(access.block_public_policy).toBe(true);
    expect(access.ignore_public_acls).toBe(true);
    expect(access.restrict_public_buckets).toBe(true);
    const versioning = resource("aws_s3_bucket_versioning", "documents");
    expect(block(versioning, "versioning_configuration").status).toBe("Enabled");
    const encryption = JSON.stringify(resource("aws_s3_bucket_server_side_encryption_configuration", "documents"));
    expect(encryption).toContain("AES256");
    const policy = String(resource("aws_s3_bucket_policy", "documents").policy);
    expect(policy).toContain("aws:SecureTransport");
  });

  it("matches the copy flow and grants no delete outside kept sample files", () => {
    const types = (plan.resource_changes ?? []).map((change) => change.type);
    expect(types).not.toContain("aws_ssm_parameter");
    const worker = statements(String(resource("aws_iam_role_policy", "worker").policy));
    expect(actions(worker, "s3:GetObject").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/deploy/*",
      "arn:aws:s3:::dd-recovery-plan-test/documents/*",
      "arn:aws:s3:::dd-recovery-plan-test/reports/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/reports/*",
      "arn:aws:s3:::dd-recovery-plan-test/uploads/*",
    ]);
    expect(actions(worker, "s3:PutObject").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/documents/*",
      "arn:aws:s3:::dd-recovery-plan-test/reports/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/reports/*",
    ]);
    expect(actions(worker, "ssm:GetParameter").some((arn) => arn.endsWith("parameter/dd/worker/database-url"))).toBe(true);
    expect(actions(worker, "ssm:GetParameter").some((arn) => arn.endsWith("parameter/dd/worker/anthropic-api-key"))).toBe(true);
    const all = JSON.stringify(plan);
    // The only delete anywhere: the worker's sample purge, by version, under samples/kept/, samples/reports/ and
    // samples/converting/ (E3b-1b: conversion copies), never documents/ or reports/, where customer files live.
    expect([...new Set(all.match(/s3:Delete[A-Za-z]*/g) ?? [])]).toEqual(["s3:DeleteObjectVersion"]);
    expect(actions(worker, "s3:DeleteObjectVersion").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/kept/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/reports/*",
    ]);
    expect(all).not.toContain("oidc.vercel.com");
    expect(all).not.toContain("AssumeRoleWithWebIdentity");
    expect((plan.resource_changes ?? []).some((change) => change.type === "aws_iam_role" && change.name === "web")).toBe(false);
  });

  it("gives dd-web the copy actions and a read of stored documents, with no other policy and no login", () => {
    const types = (plan.resource_changes ?? []).map((change) => change.type);
    expect(types).not.toContain("aws_iam_access_key");
    expect(types).not.toContain("aws_iam_user_login_profile");
    // dd-web's one policy is a customer managed policy attached to the user (the inline total is 2,048 characters).
    const attachments = (plan.resource_changes ?? []).filter((change) => change.type === "aws_iam_user_policy_attachment");
    expect(attachments.map((change) => change.name)).toEqual(["dd_web"]);
    expect(resource("aws_iam_user_policy_attachment", "dd_web").user).toBe("dd-web");
    expect(configReferences("aws_iam_user_policy_attachment", "dd_web", "policy_arn")).toContain("aws_iam_policy.dd_web");
    const managed = (plan.resource_changes ?? []).filter((change) => change.type === "aws_iam_policy").map((change) => change.name);
    expect(managed).toEqual(["dd_web"]);
    expect(types).not.toContain("aws_iam_user_group_membership");
    expect(types).not.toContain("aws_iam_openid_connect_provider");
    const users = (plan.resource_changes ?? []).filter((change) => change.type === "aws_iam_user").map((change) => change.name);
    expect(users.sort()).toEqual(["dd_portal", "dd_web"]);
    const userPolicies = (plan.resource_changes ?? []).filter((change) => change.type === "aws_iam_user_policy").map((change) => change.name);
    expect(userPolicies.sort()).toEqual(["dd_portal"]);

    const user = resource("aws_iam_user", "dd_web");
    expect(user.name).toBe("dd-web");
    expect(user.permissions_boundary ?? null).toBeNull();
    const policyResource = resource("aws_iam_policy", "dd_web");
    expect(policyResource.name).toBe("dd-web-documents");
    const web = statements(String(policyResource.policy));
    expect(web.flatMap((statement) => statement.actions).sort()).toEqual([
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:GetObjectVersion",
      "s3:GetObjectVersion",
      "s3:GetObjectVersion",
      "s3:GetObjectVersion",
      "s3:PutObject",
      "s3:PutObject",
      "s3:PutObject",
      "s3:PutObject",
      "s3:PutObject",
      "ses:SendEmail",
      "ses:SendRawEmail",
    ]);
    expect(actions(web, "s3:GetObject").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/authorizations/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/correspondence/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/packages/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/representation/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/sent/*",
      "arn:aws:s3:::dd-recovery-plan-test/documents/*",
      "arn:aws:s3:::dd-recovery-plan-test/evidence/*",
      "arn:aws:s3:::dd-recovery-plan-test/incoming/*",
      "arn:aws:s3:::dd-recovery-plan-test/reports/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/reports/*",
    ]);
    expect(actions(web, "s3:PutObject").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/authorizations/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/correspondence/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/packages/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/representation/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/sent/*",
      "arn:aws:s3:::dd-recovery-plan-test/documents/*",
      "arn:aws:s3:::dd-recovery-plan-test/evidence/*",
      "arn:aws:s3:::dd-recovery-plan-test/incoming/*",
    ]);
    // D3a-1 to D3a-4a: authorization, representation, package copies, sent MIME and carrier emails are read back by the version id their rows pin.
    expect(actions(web, "s3:GetObjectVersion").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/authorizations/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/correspondence/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/packages/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/representation/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/sent/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/kept/*",
    ]);
    // Nothing under disputes/ but the correspondence, representation, package and sent prefixes; no delete anywhere under disputes/.
    expect(web.flatMap((statement) => statement.resources).filter((arn) => arn.includes("/disputes/")).sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/disputes/correspondence/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/packages/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/representation/*",
      "arn:aws:s3:::dd-recovery-plan-test/disputes/sent/*",
    ]);
    const policy = String(resource("aws_s3_bucket_policy", "documents").policy);
    expect(policy).toContain("s3:if-none-match");
    expect(policy).toContain("arn:aws:s3:::dd-recovery-plan-test/evidence/*");
    expect(policy).toContain("DenyEvidencePutWithoutIfNoneMatch");
  });

  it("lets dd-web and the worker read sample files only by version, and write under samples/ only sample reports and conversion copies", () => {
    const web = statements(String(resource("aws_iam_policy", "dd_web").policy));
    const worker = statements(String(resource("aws_iam_role_policy", "worker").policy));
    for (const policy of [web, worker]) {
      // Kept files and staged conversion copies (E3b-1b) are read by version.
      expect(actions(policy, "s3:GetObjectVersion").filter((arn) => arn.includes("/samples/")).sort()).toEqual([
        "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
        "arn:aws:s3:::dd-recovery-plan-test/samples/kept/*",
      ]);
      // No read of the kept files that names no version, and nothing on samples/incoming/ or a bare samples/*.
      const sampleArns = policy.flatMap((statement) => statement.resources).filter((arn) => arn.includes("/samples/"));
      expect([...new Set(sampleArns)].sort()).toEqual([
        "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
        "arn:aws:s3:::dd-recovery-plan-test/samples/kept/*",
        "arn:aws:s3:::dd-recovery-plan-test/samples/reports/*",
      ]);
    }
    // The only plain read under samples/: the sample reports (E3b-1a), and for the worker the conversion copies it
    // checks before trusting an existing object at a conversion key.
    expect(actions(web, "s3:GetObject").filter((arn) => arn.includes("/samples/"))).toEqual(["arn:aws:s3:::dd-recovery-plan-test/samples/reports/*"]);
    expect(actions(worker, "s3:GetObject").filter((arn) => arn.includes("/samples/")).sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/reports/*",
    ]);
    // dd-web only reads. The worker writes the sample reports and the conversion copies, nothing else under samples/.
    expect(actions(web, "s3:PutObject").filter((arn) => arn.includes("/samples/"))).toEqual([]);
    expect(actions(worker, "s3:PutObject").filter((arn) => arn.includes("/samples/")).sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/reports/*",
    ]);
    // The worker reads nothing else by version. dd-web's other version reads are checked in the dd-web test.
    expect(actions(worker, "s3:GetObjectVersion").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/samples/converting/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/kept/*",
    ]);
    // dd-web deletes nothing. The worker lists and deletes versions under samples/kept/, samples/reports/ and
    // samples/converting/ only.
    expect(web.flatMap((statement) => statement.actions).filter((action) => /Delete|ListBucketVersions/.test(action))).toEqual([]);
    const raw = JSON.parse(String(resource("aws_iam_role_policy", "worker").policy)) as { Statement: RawStatement[] };
    const listing = raw.Statement.filter((statement) => [statement.Action].flat().includes("s3:ListBucketVersions"));
    expect(listing).toHaveLength(1);
    expect(listing[0]).toMatchObject({
      Resource: "arn:aws:s3:::dd-recovery-plan-test",
      Condition: { StringLike: { "s3:prefix": ["samples/kept/*", "samples/reports/*", "samples/converting/*"] } },
    });
  });

  it("gives dd-portal a read of reports and a put and read of uploads only, with no other policy and no login", () => {
    const user = resource("aws_iam_user", "dd_portal");
    expect(user.name).toBe("dd-portal");
    expect(user.permissions_boundary ?? null).toBeNull();
    const policyResource = resource("aws_iam_user_policy", "dd_portal");
    expect(policyResource.user).toBe("dd-portal");
    expect(policyResource.name).toBe("dd-portal-reports");
    const portal = statements(String(policyResource.policy));
    expect(portal.flatMap((statement) => statement.actions).sort()).toEqual([
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:GetObjectVersion",
      "s3:ListBucket",
      "s3:PutObject",
      "s3:PutObject",
      "s3:PutObject",
      "ses:SendEmail",
    ]);
    expect(actions(portal, "s3:GetObject").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/disputes/packages/*",
      "arn:aws:s3:::dd-recovery-plan-test/reports/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/incoming/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/reports/*",
      "arn:aws:s3:::dd-recovery-plan-test/uploads/*",
    ]);
    expect(actions(portal, "s3:PutObject").sort()).toEqual([
      "arn:aws:s3:::dd-recovery-plan-test/samples/incoming/*",
      "arn:aws:s3:::dd-recovery-plan-test/samples/kept/*",
      "arn:aws:s3:::dd-recovery-plan-test/uploads/*",
    ]);
    expect(String(policyResource.policy)).not.toContain("documents/");
  });

  it("lets dd-portal put sample audit files, read only the incoming ones by version, and nothing else under samples/", () => {
    const portal = statements(String(resource("aws_iam_user_policy", "dd_portal").policy));
    expect(actions(portal, "s3:GetObjectVersion").filter((arn) => arn.includes("/samples/"))).toEqual(["arn:aws:s3:::dd-recovery-plan-test/samples/incoming/*"]);
    // No read of the kept copies, no delete, and no bare samples/* grant.
    const all = portal.flatMap((statement) => statement.resources);
    expect(all).not.toContain("arn:aws:s3:::dd-recovery-plan-test/samples/*");
    expect(actions(portal, "s3:GetObject")).not.toContain("arn:aws:s3:::dd-recovery-plan-test/samples/kept/*");
    expect(portal.flatMap((statement) => statement.actions).filter((action) => /Delete|\*/.test(action))).toEqual([]);
    expect(portal.flatMap((statement) => statement.actions).filter((action) => /List/.test(action))).toEqual(["s3:ListBucket"]);
  });

  it("lets dd-portal list only samples/incoming/, so a missing sample is a 404 and not a 403", () => {
    const raw = portalPolicy();
    const list = raw.Statement.filter((statement) => [statement.Action].flat().includes("s3:ListBucket"));
    expect(list).toHaveLength(1);
    expect([list[0]?.Resource].flat()).toEqual(["arn:aws:s3:::dd-recovery-plan-test"]);
    expect(list[0]?.Condition).toEqual({ StringLike: { "s3:prefix": "samples/incoming/*" } });
  });

  it("lets dd-portal copy into samples/kept/ only from samples/incoming/ in the same bucket", () => {
    const raw = portalPolicy();
    const kept = raw.Statement.filter((statement) => [statement.Resource].flat().some((arn) => arn.includes("samples/kept/")));
    expect(kept).toHaveLength(1);
    expect([kept[0]?.Action].flat()).toEqual(["s3:PutObject"]);
    expect([kept[0]?.Resource].flat()).toEqual(["arn:aws:s3:::dd-recovery-plan-test/samples/kept/*"]);
    expect(kept[0]?.Condition).toEqual({ StringLike: { "s3:x-amz-copy-source": "dd-recovery-plan-test/samples/incoming/*" } });
    // The presigned POST's grant is separate and has no kept resource.
    const incoming = raw.Statement.find((statement) => statement.Sid === "PutIncomingSamples");
    expect([incoming?.Resource].flat()).toEqual(["arn:aws:s3:::dd-recovery-plan-test/samples/incoming/*"]);
    expect(incoming?.Condition).toBeUndefined();
  });

  it("lets dd-portal read dispute package copies only, by version, and nothing else under disputes/ or authorizations/", () => {
    const portal = statements(String(resource("aws_iam_user_policy", "dd_portal").policy));
    const disputes = portal.filter((statement) => statement.resources.some((arn) => arn.includes("/disputes/")));
    expect(disputes).toHaveLength(1);
    expect(disputes[0]?.actions.sort()).toEqual(["s3:GetObject", "s3:GetObjectVersion"]);
    expect(disputes[0]?.resources).toEqual(["arn:aws:s3:::dd-recovery-plan-test/disputes/packages/*"]);
    const all = portal.flatMap((statement) => statement.resources);
    expect(all.filter((arn) => arn.includes("/authorizations/") || arn.includes("/documents/"))).toEqual([]);
    expect(actions(portal, "s3:PutObject").filter((arn) => arn.includes("/disputes/"))).toEqual([]);
  });

  it("lets dd-web send email only as the one dispute sender, through its domain or email address identity", () => {
    const raw = JSON.parse(String(resource("aws_iam_policy", "dd_web").policy)) as { Statement: RawStatement[] };
    const ses = raw.Statement.filter((statement) => [statement.Action].flat().some((action) => action.startsWith("ses:")));
    expect(ses).toHaveLength(1);
    // Carrier emails go out with Content.Raw (D3a-3), so the raw action is allowed on the same resources and condition.
    expect([ses[0]?.Action].flat().sort()).toEqual(["ses:SendEmail", "ses:SendRawEmail"]);
    expect([ses[0]?.Resource].flat().sort()).toEqual([
      `arn:aws:ses:us-east-2:${portalAccountId}:identity/disputes@example.org`,
      `arn:aws:ses:us-east-2:${portalAccountId}:identity/example.org`,
    ]);
    expect(ses[0]?.Condition).toEqual({ StringEquals: { "ses:FromAddress": "disputes@example.org" } });
  });

  it("lets dd-portal send email only as the one sample audit sender, through its domain or email address identity", () => {
    const raw = portalPolicy();
    const ses = raw.Statement.filter((statement) => [statement.Action].flat().some((action) => action.startsWith("ses:")));
    expect(ses).toHaveLength(1);
    expect([ses[0]?.Action].flat()).toEqual(["ses:SendEmail"]);
    // SES authorizes against the email address identity when the sender is also verified as an address.
    expect([ses[0]?.Resource].flat().sort()).toEqual([
      `arn:aws:ses:us-east-2:${portalAccountId}:identity/audits@example.com`,
      `arn:aws:ses:us-east-2:${portalAccountId}:identity/example.com`,
    ]);
    expect(ses[0]?.Condition).toEqual({ StringEquals: { "ses:FromAddress": "audits@example.com" } });
    // Terraform does not create or verify the domain identity.
    expect((plan.resource_changes ?? []).filter((change) => change.type.startsWith("aws_ses") && change.type.includes("domain"))).toEqual([]);
  });

  it("expires sample audit reports after 14 days, and lets the portal read them and nothing else new", () => {
    const rules = resource("aws_s3_bucket_lifecycle_configuration", "documents").rule as Record<string, unknown>[];
    const reports = rules.find((item) => item.id === "samples-reports-expire") ?? {};
    expect(reports.status).toBe("Enabled");
    expect(block(reports, "filter").prefix).toBe("samples/reports/");
    expect(block(reports, "expiration").days).toBe(14);
    expect(block(reports, "noncurrent_version_expiration").noncurrent_days).toBe(1);
    const portal = statements(String(resource("aws_iam_user_policy", "dd_portal").policy));
    const reportArns = portal.filter((statement) => statement.resources.includes("arn:aws:s3:::dd-recovery-plan-test/samples/reports/*"));
    expect(reportArns.flatMap((statement) => statement.actions)).toEqual(["s3:GetObject"]);
    // Writes under samples/ (the reports too) must ask for AES256.
    const policy = String(resource("aws_s3_bucket_policy", "documents").policy);
    expect(policy).toContain("arn:aws:s3:::dd-recovery-plan-test/samples/*");
  });

  it("expires sample uploads after a day and the checked copies after 30, and keeps the copies unwritable", () => {
    const lifecycle = resource("aws_s3_bucket_lifecycle_configuration", "documents");
    const rules = lifecycle.rule as Record<string, unknown>[];
    const incoming = rules.find((item) => item.id === "samples-incoming-expire") ?? {};
    expect(incoming.status).toBe("Enabled");
    expect(block(incoming, "filter").prefix).toBe("samples/incoming/");
    expect(block(incoming, "expiration").days).toBe(1);
    expect(block(incoming, "noncurrent_version_expiration").noncurrent_days).toBe(1);
    const kept = rules.find((item) => item.id === "samples-kept-expire") ?? {};
    expect(kept.status).toBe("Enabled");
    expect(block(kept, "filter").prefix).toBe("samples/kept/");
    expect(block(kept, "expiration").days).toBe(30);
    expect(block(kept, "noncurrent_version_expiration").noncurrent_days).toBe(1);
    const policy = JSON.parse(String(resource("aws_s3_bucket_policy", "documents").policy)) as {
      Statement: { Sid: string; Effect: string; Action: string | string[]; Resource: string | string[]; Condition: Record<string, Record<string, string>> }[];
    };
    const copyOnly = policy.Statement.find((statement) => statement.Sid === "DenyKeptSamplePutWithoutCopySource");
    expect(copyOnly).toMatchObject({ Effect: "Deny", Action: "s3:PutObject", Resource: "arn:aws:s3:::dd-recovery-plan-test/samples/kept/*" });
    expect(copyOnly?.Condition).toEqual({ Null: { "s3:x-amz-copy-source": "true" } });
    // Write-once, like evidence/: a write to samples/kept/ without If-None-Match is denied.
    const once = policy.Statement.find((statement) => statement.Sid === "DenyKeptSamplePutWithoutIfNoneMatch");
    expect(once).toMatchObject({ Effect: "Deny", Action: "s3:PutObject", Resource: "arn:aws:s3:::dd-recovery-plan-test/samples/kept/*" });
    expect(once?.Condition).toEqual({ Null: { "s3:if-none-match": "true" } });
    const aes = policy.Statement.find((statement) => statement.Sid === "DenyUploadWithoutAes256");
    expect([aes?.Resource].flat().sort()).toEqual(["arn:aws:s3:::dd-recovery-plan-test/samples/*", "arn:aws:s3:::dd-recovery-plan-test/uploads/*"]);
  });

  it("gives the worker a public address, no inbound rule, and no secret in user data", () => {
    const instance = resource("aws_instance", "worker");
    expect(instance.instance_type).toBe("t4g.micro");
    expect(instance.associate_public_ip_address).toBe(true);
    expect(instance.key_name ?? null).toBeNull();
    const group = resource("aws_security_group", "worker");
    expect(group.ingress ?? []).toEqual([]);
    expect(egressRules(group.egress).some((rule) => rule.from_port === 22 || rule.to_port === 22)).toBe(false);
    expect(typeof instance.user_data).toBe("string");
    expect(String(instance.user_data).length).toBeGreaterThan(0);
    const script = fs.readFileSync(path.join(infra, "worker-user-data.sh"), "utf8");
    const rendered = script.replaceAll("${bucket}", "dd-recovery-plan-test");
    expect(rendered).toContain("DD_BUCKET=dd-recovery-plan-test");
    expect(rendered).toContain("dnf install -y nodejs24");
    expect(rendered).toContain("ExecStart=/usr/bin/node-24 /opt/dd-worker/main.mjs");
    expect(rendered).toContain("MemoryMax=768M");
    expect(rendered).toContain("sleep 10");
    expect(rendered).not.toContain("command -v node");
    const unitAt = rendered.indexOf("cat > /etc/systemd/system/dd-worker.service");
    const reloadAt = rendered.indexOf("systemctl daemon-reload");
    const installAt = rendered.indexOf("dnf install -y nodejs24");
    expect(unitAt).toBeGreaterThan(-1);
    expect(unitAt).toBeLessThan(reloadAt);
    expect(reloadAt).toBeLessThan(installAt);
    for (const forbidden of ["postgres://", "sk-ant", "AKIA", "BEGIN OPENSSH", "BEGIN RSA", "password="]) {
      expect(rendered, forbidden).not.toContain(forbidden);
    }
    for (const line of [
      "DynamicUser=yes",
      "NoNewPrivileges=yes",
      "ProtectSystem=strict",
      "ProtectHome=yes",
      "PrivateTmp=yes",
      "ReadOnlyPaths=/opt/dd-worker",
      "install -d -o root -g root -m 0755 /opt/dd-worker",
    ]) {
      expect(rendered, line).toContain(line);
    }
    expect(rendered).not.toContain("User=root");
    expect(String(instance.user_data)).toBe(createHash("sha1").update(rendered).digest("hex"));
  });

  it("keeps the customer pool separate, admin-only, and without a client secret", () => {
    const pool = resource("aws_cognito_user_pool", "portal");
    expect(pool.name).toBe("dd-portal");
    expect(fs.readFileSync(path.join(infra, "versions.tf"), "utf8")).toContain('region                      = "us-east-2"');
    expect(pool.user_pool_tier).toBe("ESSENTIALS");
    expect(block(pool, "admin_create_user_config").allow_admin_create_user_only).toBe(true);
    expect(pool.username_attributes).toEqual(["email"]);
    const factors = block(pool, "sign_in_policy").allowed_first_auth_factors;
    expect(Array.isArray(factors) ? [...factors].map(String).sort() : []).toEqual(["EMAIL_OTP", "PASSWORD", "WEB_AUTHN"]);
    const passkey = block(pool, "web_authn_configuration");
    expect(passkey.relying_party_id).toBe("portal.example.com");
    expect(passkey.user_verification).toBe("required");
    const email = block(pool, "email_configuration");
    expect(email.email_sending_account).toBe("DEVELOPER");
    // Cognito takes "Name <address>" here. The SES identity, its ARN and its policy stay on the bare address.
    expect(email.from_email_address).toBe("Tidemark <codes@example.com>");
    expect(email.source_arn).toBe(`arn:aws:ses:us-east-2:${portalAccountId}:identity/codes@example.com`);
    expect(portalSesPolicyResources()).toEqual(["local.portal_ses_identity_arn"]);
    expect(resource("aws_ses_email_identity", "portal").email).toBe("codes@example.com");
    const sesPolicy = resource("aws_ses_identity_policy", "portal_cognito");
    expect(sesPolicy.name).toBe("dd-portal-cognito-send");
    expect(sesPolicy.identity).toBe("codes@example.com");
    expect(unknown("aws_ses_identity_policy", "portal_cognito").policy).toBe(true);
    const ses = fs.readFileSync(path.join(infra, "portal-cognito.tf"), "utf8");
    expect(ses).toContain("ses:SendEmail");
    expect(ses).toContain("ses:SendRawEmail");
    expect(ses).toContain("email.cognito-idp.amazonaws.com");
    expect(ses).toContain("aws:SourceArn");
    const readme = fs.readFileSync(path.join(infra, "README.md"), "utf8");
    expect(readme).toContain("sandbox");
    expect(readme).toContain("production access");
    const client = resource("aws_cognito_user_pool_client", "portal");
    expect(client.name).toBe("dd-portal");
    expect(client.generate_secret).toBe(false);
    expect([...(Array.isArray(client.explicit_auth_flows) ? client.explicit_auth_flows : [])].map(String).sort()).toEqual([
      "ALLOW_REFRESH_TOKEN_AUTH",
      "ALLOW_USER_AUTH",
    ]);
    const outputs = fs.readFileSync(path.join(infra, "outputs.tf"), "utf8");
    expect(outputs).toContain("portal_user_pool_id");
    expect(outputs).toContain("portal_client_id");
    const ci = fs.readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
    expect(ci).not.toContain("terraform apply");
  });

  it("opens worker egress on 5432 for Neon", () => {
    const rules = egressRules(resource("aws_security_group", "worker").egress);
    expect(rules.map((rule) => rule.from_port).sort((a, b) => a - b)).toEqual([443, 5432]);
    const postgres = rules.find((rule) => rule.from_port === 5432);
    expect(postgres).toMatchObject({ to_port: 5432, protocol: "tcp", cidr_blocks: ["0.0.0.0/0"] });
  });
});

type PlanConfiguration = {
  root_module?: {
    resources?: { type: string; name: string; expressions?: Record<string, unknown> }[];
  };
};

function terraform(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("terraform", args, { cwd: infra, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr || error.message));
        return;
      }
      resolve(stdout);
    });
  });
}

function startSts(accountId: string): Promise<{ server: Server; url: string }> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <GetCallerIdentityResult>
    <Arn>arn:aws:iam::${accountId}:user/terraform-plan</Arn>
    <UserId>AIDAAAAAAAAAAAAAAAAAA</UserId>
    <Account>${accountId}</Account>
  </GetCallerIdentityResult>
  <ResponseMetadata>
    <RequestId>00000000-0000-0000-0000-000000000000</RequestId>
  </ResponseMetadata>
</GetCallerIdentityResponse>`;
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "Content-Type": "text/xml", "Content-Length": Buffer.byteLength(body) });
    response.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("STS stub failed to listen");
      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function configReferences(type: string, name: string, attribute: string): string[] {
  const found = plan.configuration?.root_module?.resources?.find((item) => item.type === type && item.name === name);
  const references = (found?.expressions?.[attribute] as { references?: unknown } | undefined)?.references;
  return Array.isArray(references) ? references.map(String) : [];
}

function portalSesPolicyResources(): string[] {
  const found = plan.configuration?.root_module?.resources?.find(
    (item) => item.type === "aws_iam_policy_document" && item.name === "portal_ses",
  );
  const statement = found?.expressions?.statement;
  const firstStatement = Array.isArray(statement) ? statement[0] : undefined;
  if (firstStatement === null || typeof firstStatement !== "object") throw new Error("missing portal SES policy");
  const references = (firstStatement as { resources?: { references?: unknown } }).resources?.references;
  if (!Array.isArray(references)) throw new Error("missing portal SES policy resources");
  return references.map(String);
}

function resource(type: string, name: string): Record<string, unknown> {
  const found = (plan.resource_changes ?? []).find((change) => change.type === type && change.name === name);
  if (found?.change.after == null) throw new Error(`missing ${type}.${name}`);
  return found.change.after;
}

function unknown(type: string, name: string): Record<string, unknown> {
  const found = (plan.resource_changes ?? []).find((change) => change.type === type && change.name === name);
  const value = found?.change.after_unknown;
  if (value === null || typeof value !== "object") throw new Error(`missing unknown ${type}.${name}`);
  return value as Record<string, unknown>;
}

function corsRule(rules: Record<string, unknown>[], method: string): Record<string, unknown> {
  const found = rules.filter((rule) => JSON.stringify(rule.allowed_methods) === JSON.stringify([method]));
  if (found.length !== 1 || found[0] === undefined) throw new Error(`expected one ${method} CORS rule`);
  return found[0];
}

function first(value: unknown): Record<string, unknown> {
  const item = Array.isArray(value) ? value[0] : value;
  if (item === null || typeof item !== "object") throw new Error("missing block");
  return item as Record<string, unknown>;
}

function block(value: Record<string, unknown>, key: string): Record<string, unknown> {
  return first(value[key]);
}

function statements(policy: string): { actions: string[]; resources: string[] }[] {
  const parsed = JSON.parse(policy) as {
    Statement?: { Action?: string | string[]; Resource?: string | string[] }[];
  };
  return (parsed.Statement ?? []).map((statement) => ({
    actions: statement.Action === undefined ? [] : [statement.Action].flat(),
    resources: statement.Resource === undefined ? [] : [statement.Resource].flat(),
  }));
}

type RawStatement = { Sid?: string; Action: string | string[]; Resource: string | string[]; Condition?: Record<string, Record<string, string | string[]>> };

function portalPolicy(): { Statement: RawStatement[] } {
  return JSON.parse(String(resource("aws_iam_user_policy", "dd_portal").policy)) as { Statement: RawStatement[] };
}

function actions(items: { actions: string[]; resources: string[] }[], action: string): string[] {
  return items.filter((item) => item.actions.includes(action)).flatMap((item) => item.resources);
}

function egressRules(value: unknown): { from_port: number; to_port: number; protocol: string; cidr_blocks: string[] }[] {
  const items = Array.isArray(value) ? value : [value];
  return items.filter((item) => item !== null && typeof item === "object").map((item) => {
    const rule = item as Record<string, unknown>;
    return {
      from_port: Number(rule.from_port),
      to_port: Number(rule.to_port),
      protocol: String(rule.protocol),
      cidr_blocks: Array.isArray(rule.cidr_blocks) ? rule.cidr_blocks.map(String) : [],
    };
  });
}
