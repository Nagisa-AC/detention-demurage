"use server";

import { revalidatePath } from "next/cache";
import { saveCustomerSettings, type SettingsProblem } from "../../../settings";
import { carrierKindProblems, carrierMarkProblems, carrierNameProblems, isSettingsDraft, settingsYaml, type SettingsDraft } from "../../../settings-draft";
import { requireSession } from "../../../session";

export type SettingsFormState = { message: string; problems: SettingsProblem[] };

export async function saveSettings(_previous: SettingsFormState, formData: FormData): Promise<SettingsFormState> {
  const session = await requireSession({ path: "/customers" });
  const customerId = field(formData, "customerId");
  let draft: unknown;
  try {
    draft = JSON.parse(field(formData, "draft"));
  } catch {
    return { message: "", problems: [{ path: "document", message: "is not a valid form" }] };
  }
  if (!isSettingsDraft(draft)) {
    return { message: "", problems: [{ path: "document", message: "is not a valid form" }] };
  }
  const rowProblems = [...carrierKindProblems(draft), ...carrierNameProblems(draft), ...carrierMarkProblems(draft)];
  if (rowProblems.length > 0) return { message: "", problems: rowProblems };
  try {
    const result = await saveCustomerSettings({
      customerId,
      yaml: settingsYaml(draft),
      actor: session.name,
      termChange: draft.termChange === "" ? null : draft.termChange,
      opened: draft.terms.map((term) => ({
        partyId: term.billingParty,
        reference: term.serviceContract,
        versionId: term.openedVersionId,
      })),
    });
    if (result.ok) {
      revalidatePath("/customers");
      revalidatePath(`/customers/${customerId}`);
      revalidatePath(`/customers/${customerId}/settings`);
      return { message: `Settings saved as version ${result.version}.`, problems: [] };
    }
    return { message: "", problems: result.problems.map((problem) => rowPath(problem, draft)) };
  } catch {
    return { message: "Settings could not be saved.", problems: [] };
  }
}

/** The save names a carrier by id. The form shows the problem on that carrier's row. */
function rowPath(problem: SettingsProblem, draft: SettingsDraft): SettingsProblem {
  if (!problem.path.startsWith("party_names.")) return problem;
  const id = problem.path.slice("party_names.".length);
  const index = draft.carriers.findIndex((carrier) => carrier.id === id);
  return index < 0 ? problem : { ...problem, path: `party_names.${index}` };
}

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}
