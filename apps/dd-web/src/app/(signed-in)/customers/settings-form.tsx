"use client";

import { useId, useState, type ReactNode } from "react";
import { Button } from "ui";
import { useKeptForm } from "../kept-form";
import type { CustomerConfig } from "dd-core";
import type { SettingsProblem } from "../../../settings";
import {
  BILLER_KIND_OPTIONS,
  NO_AUTHORIZATION,
  addCarrier,
  addRate,
  addTerm,
  blankDraft,
  draftFromConfig,
  recordAuthorization,
  removeCarrier,
  removeRate,
  removeTerm,
  settingsYaml,
  type CarrierDraft,
  type CarrierStance,
  type SettingsDraft,
  type TermDraft,
} from "../../../settings-draft";
import styles from "./customers.module.css";
import { saveSettings, type SettingsFormState } from "./save-settings";

const initial: SettingsFormState = { message: "", problems: [] };

export function SettingsForm({
  customerId,
  configId,
  displayName,
  config,
  terms = [],
  canRecordAuthorization = false,
}: {
  customerId: string;
  configId: string;
  displayName: string;
  config: CustomerConfig | null;
  terms?: TermDraft[];
  /** True only for a customer converted from a sample audit that has no signed authorization on file yet. */
  canRecordAuthorization?: boolean;
}) {
  const [draft, setDraft] = useState<SettingsDraft>(() => {
    const base = config === null ? blankDraft({ configId, name: displayName }) : draftFromConfig(config);
    return { ...base, terms, contractTermsPresent: terms.length > 0 };
  });
  const [yaml, setYaml] = useState(false);
  // Every field is controlled by the draft, so the form is never reset: a reset would show other options than the draft holds.
  const [state, form, pending] = useKeptForm(saveSettings, initial);
  const base = useId();
  const saved = state.message.startsWith("Settings saved");
  const problems = state.problems;
  const shown = new Set<string>();

  function take(path: string): string {
    const problem = problems.find((item) => item.path === path);
    if (problem === undefined) return "";
    shown.add(path);
    return problem.message;
  }

  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="draft" value={JSON.stringify(draft)} />
      <div className={styles.toolbar}>
        <Button
          variant="secondary"
          aria-pressed={yaml}
          onClick={() => setYaml((open) => !open)}
        >
          {yaml ? "Back to the form" : "View as YAML"}
        </Button>
        <p className={styles.help}>Saving stores a new version and keeps the current one.</p>
      </div>
      {yaml ? (
        <div className={styles.fld}>
          <label htmlFor={`${base}-yaml`}>YAML</label>
          <textarea id={`${base}-yaml`} readOnly spellCheck={false} value={settingsYaml(draft)} />
          <p className={styles.help}>Reference only. Edit the form, then save.</p>
        </div>
      ) : (
        <>
          <section className={styles.section} aria-labelledby={`${base}-engagement`}>
            <h3 id={`${base}-engagement`}>Engagement</h3>
            <Field id={`${base}-id`} label="Customer ID" help="Permanent. Settings always use this id.">
              <input id={`${base}-id`} className={styles.mono} value={draft.configId} readOnly />
            </Field>
            <div className={styles.fieldRow}>
              <Field id={`${base}-name`} label="Name" error={take("name")}>
                <input
                  id={`${base}-name`}
                  value={draft.name}
                  aria-invalid={take("name") !== ""}
                  autoComplete="off"
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </Field>
              <Field
                id={`${base}-fee`}
                label="Fee %"
                error={take("fee_pct")}
                help="0 to 100. 25 is stored as 0.25."
              >
                <input
                  id={`${base}-fee`}
                  type="number"
                  min={0}
                  max={100}
                  step="any"
                  inputMode="decimal"
                  value={draft.feePercent}
                  aria-invalid={problems.some((problem) => problem.path === "fee_pct")}
                  onChange={(event) => setDraft({ ...draft, feePercent: event.target.value })}
                />
              </Field>
            </div>
            <div className={styles.fieldRow}>
              <Field
                id={`${base}-billed`}
                label="Billed as (deprecated)"
                error={take("billed_party_role")}
                help="Deprecated. This no longer affects the rules and will be removed."
              >
                <select
                  id={`${base}-billed`}
                  value={draft.billedAs}
                  aria-invalid={take("billed_party_role") !== ""}
                  onChange={(event) => setDraft({ ...draft, billedAs: event.target.value })}
                >
                  <option value="direct">Direct</option>
                  <option value="nvocc_passthrough">Through a forwarder</option>
                </select>
              </Field>
              {draft.billedAs === "nvocc_passthrough" ? (
                <Field id={`${base}-forwarder`} label="Forwarder name" error={take("nvocc")}>
                  <input
                    id={`${base}-forwarder`}
                    value={draft.forwarder}
                    aria-invalid={take("nvocc") !== ""}
                    autoComplete="off"
                    onChange={(event) => setDraft({ ...draft, forwarder: event.target.value })}
                  />
                </Field>
              ) : null}
            </div>
            <div className={styles.fieldRow}>
              <Field
                id={`${base}-retention`}
                label="Retention days"
                error={take("retention_days_after_close")}
                help="Days documents are kept after the case closes."
              >
                <input
                  id={`${base}-retention`}
                  type="number"
                  min={1}
                  step={1}
                  value={draft.retentionDays}
                  aria-invalid={take("retention_days_after_close") !== ""}
                  onChange={(event) => setDraft({ ...draft, retentionDays: event.target.value })}
                />
              </Field>
            </div>
            <Field
              id={`${base}-real`}
              label="Accepts real documents"
              help="Read only. Use the Real documents section to change this."
            >
              <input id={`${base}-real`} value={draft.acceptsRealDocuments ? "On" : "Off"} readOnly />
            </Field>
          </section>
          <section className={styles.section} aria-labelledby={`${base}-authorization`}>
            <h3 id={`${base}-authorization`}>Authorization</h3>
            {draft.hasAuthorization === false ? (
              <>
                <p className={styles.help}>
                  {NO_AUTHORIZATION}. Carriers can only be marked Check only: their invoices are checked, and nothing
                  is disputed.
                </p>
                {canRecordAuthorization ? (
                  <Button variant="secondary" onClick={() => setDraft(recordAuthorization(draft))}>
                    Record signed authorization
                  </Button>
                ) : null}
              </>
            ) : (
              <>
            <Field id={`${base}-document`} label="Document name" error={take("authorization.document")}>
              <input
                id={`${base}-document`}
                value={draft.document}
                aria-invalid={take("authorization.document") !== ""}
                autoComplete="off"
                onChange={(event) => setDraft({ ...draft, document: event.target.value })}
              />
            </Field>
            <div className={styles.fieldRow}>
              <Field id={`${base}-signed`} label="Signed on" error={take("authorization.signed_on")}>
                <input
                  id={`${base}-signed`}
                  type="date"
                  value={draft.signedOn}
                  aria-invalid={take("authorization.signed_on") !== ""}
                  onChange={(event) => setDraft({ ...draft, signedOn: event.target.value })}
                />
              </Field>
              <Field id={`${base}-until`} label="Valid until" error={take("authorization.valid_until")}>
                <input
                  id={`${base}-until`}
                  type="date"
                  value={draft.validUntil}
                  aria-invalid={take("authorization.valid_until") !== ""}
                  onChange={(event) => setDraft({ ...draft, validUntil: event.target.value })}
                />
              </Field>
            </div>
            <p className={styles.help}>Carriers covered are the list in Carriers.</p>
              </>
            )}
          </section>
          <section className={styles.section} aria-labelledby={`${base}-carriers`}>
            <div className={styles.repeatHead}>
              <h3 id={`${base}-carriers`}>Carriers</h3>
              <Button variant="secondary" onClick={() => setDraft(addCarrier(draft))}>
                Add carrier
              </Button>
            </div>
            <SectionErrors
              problems={problems}
              paths={["authorization.covers", "billing_parties.pursue", "billing_parties.do_not_pursue", "audit_parties"]}
              shown={shown}
            />
            {draft.carriers.length === 0 ? <p className={styles.help}>No carriers yet.</p> : null}
            {draft.carriers.map((carrier, index) => (
              <div className={styles.repeat} key={`carrier-${index}`}>
                <div className={styles.fieldRow}>
                  <Field
                    id={`${base}-carrier-name-${index}`}
                    label="Name"
                    error={take(`party_names.${index}`)}
                    help={nameHelp(carrier)}
                  >
                    <input
                      id={`${base}-carrier-name-${index}`}
                      value={carrier.name}
                      autoComplete="off"
                      maxLength={120}
                      aria-invalid={take(`party_names.${index}`) !== ""}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          carriers: draft.carriers.map((row, at) =>
                            at === index ? { ...row, name: event.target.value } : row,
                          ),
                        })
                      }
                    />
                  </Field>
                  <Field
                    id={`${base}-carrier-${index}`}
                    label="Carrier ID"
                    error={take(`authorization.covers.${index}`)}
                  >
                    <input
                      id={`${base}-carrier-${index}`}
                      className={styles.mono}
                      value={carrier.id}
                      spellCheck={false}
                      autoComplete="off"
                      aria-invalid={take(`authorization.covers.${index}`) !== ""}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          carriers: draft.carriers.map((row, at) =>
                            at === index ? { ...row, id: event.target.value } : row,
                          ),
                        })
                      }
                    />
                  </Field>
                  <Field id={`${base}-stance-${index}`} label="Mark" error={take(`audit_parties.${index}`)}>
                    <select
                      id={`${base}-stance-${index}`}
                      value={carrier.stance}
                      aria-invalid={take(`audit_parties.${index}`) !== ""}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          carriers: draft.carriers.map((row, at) =>
                            at === index ? { ...row, stance: event.target.value as CarrierStance } : row,
                          ),
                        })
                      }
                    >
                      {/* Check only goes with no authorization on file; the other marks need one. */}
                      {draft.hasAuthorization === false ? (
                        <option value="audit">Check only</option>
                      ) : (
                        <>
                          {carrier.stance === "audit" ? <option value="audit">Choose a mark</option> : null}
                          <option value="pursue">Pursue</option>
                          <option value="skip">Do not pursue</option>
                          <option value="covered">Covered only</option>
                        </>
                      )}
                    </select>
                  </Field>
                  <Field
                    id={`${base}-kind-${index}`}
                    label="Kind"
                    error={take(`billing_party_kinds.${index}`)}
                  >
                    <select
                      id={`${base}-kind-${index}`}
                      value={carrier.kind}
                      aria-invalid={take(`billing_party_kinds.${index}`) !== ""}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          carriers: draft.carriers.map((row, at) =>
                            at === index ? { ...row, kind: event.target.value } : row,
                          ),
                        })
                      }
                    >
                      {carrier.kind === "" ? <option value="">Choose a kind</option> : null}
                      {BILLER_KIND_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
                <Button variant="secondary" onClick={() => setDraft(removeCarrier(draft, index))}>
                  Remove carrier
                </Button>
              </div>
            ))}
          </section>
          <section className={styles.section} aria-labelledby={`${base}-terms`}>
            <div className={styles.repeatHead}>
              <h3 id={`${base}-terms`}>Contract terms</h3>
              <Button variant="secondary" onClick={() => setDraft(addTerm(draft))}>
                Add contract term
              </Button>
            </div>
            <SectionErrors problems={problems} paths={["contract_terms", "store_contract_terms"]} shown={shown} />
            {draft.terms.length === 0 ? <p className={styles.help}>No contract terms.</p> : null}
            {draft.terms.map((term, termIndex) => (
              <div className={styles.repeat} key={`term-${termIndex}`}>
                <div className={styles.repeatHead}>
                  <h3>{term.billingParty === "" ? `Term ${termIndex + 1}` : term.billingParty}</h3>
                  <Button variant="secondary" onClick={() => setDraft(removeTerm(draft, termIndex))}>
                    Remove term
                  </Button>
                </div>
                <div className={styles.fieldRow}>
                  <Field
                    id={`${base}-party-${termIndex}`}
                    label="Carrier"
                    error={take(`contract_terms.${termIndex}.billing_party`)}
                  >
                    <input
                      id={`${base}-party-${termIndex}`}
                      className={styles.mono}
                      value={term.billingParty}
                      spellCheck={false}
                      autoComplete="off"
                      aria-invalid={take(`contract_terms.${termIndex}.billing_party`) !== ""}
                      onChange={(event) => setDraft(updateTerm(draft, termIndex, { billingParty: event.target.value }))}
                    />
                  </Field>
                  <Field
                    id={`${base}-contract-${termIndex}`}
                    label="Contract number"
                    error={take(`contract_terms.${termIndex}.service_contract`)}
                  >
                    <input
                      id={`${base}-contract-${termIndex}`}
                      className={styles.mono}
                      value={term.serviceContract}
                      spellCheck={false}
                      autoComplete="off"
                      aria-invalid={take(`contract_terms.${termIndex}.service_contract`) !== ""}
                      onChange={(event) =>
                        setDraft(updateTerm(draft, termIndex, { serviceContract: event.target.value }))
                      }
                    />
                  </Field>
                  <Field
                    id={`${base}-kind-${termIndex}`}
                    label="Contract kind"
                    error={take(`contract_terms.${termIndex}.source_kind`)}
                  >
                    <select
                      id={`${base}-kind-${termIndex}`}
                      value={term.sourceKind}
                      onChange={(event) => setDraft(updateTerm(draft, termIndex, { sourceKind: event.target.value }))}
                    >
                      <option value="service_contract">Service contract</option>
                      <option value="carrier_tariff">Carrier tariff</option>
                      <option value="nvocc_terms">NVOCC terms</option>
                      <option value="terminal_schedule">Terminal schedule</option>
                    </select>
                  </Field>
                </div>
                <fieldset className={styles.choice}>
                  <legend>What does this save do?</legend>
                  <label>
                    <input
                      type="radio"
                      name={`${base}-change`}
                      checked={draft.termChange === "amendment"}
                      onChange={() => setDraft({ ...draft, termChange: "amendment" })}
                    />
                    The terms changed on a date
                  </label>
                  <label>
                    <input
                      type="radio"
                      name={`${base}-change`}
                      checked={draft.termChange === "correction"}
                      onChange={() => setDraft({ ...draft, termChange: "correction" })}
                    />
                    Fix a mistake in these terms
                  </label>
                  <p className={styles.help}>
                    A date change starts a new version. A correction keeps these dates, and the previous version stays on file as superseded.
                  </p>
                </fieldset>
                <div className={styles.fieldRow}>
                  <Field
                    id={`${base}-from-${termIndex}`}
                    label="Valid from"
                    error={take(`contract_terms.${termIndex}.valid_from`)}
                  >
                    <input
                      id={`${base}-from-${termIndex}`}
                      type="date"
                      value={term.validFrom}
                      aria-invalid={take(`contract_terms.${termIndex}.valid_from`) !== ""}
                      onChange={(event) => setDraft(updateTerm(draft, termIndex, { validFrom: event.target.value }))}
                    />
                  </Field>
                  <Field
                    id={`${base}-to-${termIndex}`}
                    label="Valid to"
                    error={take(`contract_terms.${termIndex}.valid_to`)}
                  >
                    <input
                      id={`${base}-to-${termIndex}`}
                      type="date"
                      value={term.validTo}
                      aria-invalid={take(`contract_terms.${termIndex}.valid_to`) !== ""}
                      onChange={(event) => setDraft(updateTerm(draft, termIndex, { validTo: event.target.value }))}
                    />
                  </Field>
                </div>
                <p className={styles.help}>Valid from is the first day these terms apply. To change a number, set this to the day the change starts. Leave valid to empty when the terms have no end date.</p>
                <div className={styles.fieldRow}>
                  <Field
                    id={`${base}-demurrage-days-${termIndex}`}
                    label="Demurrage free days"
                    error={take(`contract_terms.${termIndex}.demurrage.free_days`)}
                  >
                    <input
                      id={`${base}-demurrage-days-${termIndex}`}
                      type="number"
                      step={1}
                      value={term.demurrageDays}
                      aria-invalid={take(`contract_terms.${termIndex}.demurrage.free_days`) !== ""}
                      onChange={(event) =>
                        setDraft(updateTerm(draft, termIndex, { demurrageDays: event.target.value }))
                      }
                    />
                  </Field>
                  <Field
                    id={`${base}-demurrage-basis-${termIndex}`}
                    label="Demurrage day basis"
                    error={take(`contract_terms.${termIndex}.demurrage.day_basis`)}
                  >
                    <BasisSelect
                      id={`${base}-demurrage-basis-${termIndex}`}
                      value={term.demurrageBasis}
                      invalid={take(`contract_terms.${termIndex}.demurrage.day_basis`) !== ""}
                      onChange={(value) => setDraft(updateTerm(draft, termIndex, { demurrageBasis: value }))}
                    />
                  </Field>
                </div>
                <div className={styles.fieldRow}>
                  <Field
                    id={`${base}-detention-days-${termIndex}`}
                    label="Detention free days"
                    error={take(`contract_terms.${termIndex}.detention.free_days`)}
                  >
                    <input
                      id={`${base}-detention-days-${termIndex}`}
                      type="number"
                      step={1}
                      value={term.detentionDays}
                      aria-invalid={take(`contract_terms.${termIndex}.detention.free_days`) !== ""}
                      onChange={(event) =>
                        setDraft(updateTerm(draft, termIndex, { detentionDays: event.target.value }))
                      }
                    />
                  </Field>
                  <Field
                    id={`${base}-detention-basis-${termIndex}`}
                    label="Detention day basis"
                    error={take(`contract_terms.${termIndex}.detention.day_basis`)}
                  >
                    <BasisSelect
                      id={`${base}-detention-basis-${termIndex}`}
                      value={term.detentionBasis}
                      invalid={take(`contract_terms.${termIndex}.detention.day_basis`) !== ""}
                      onChange={(value) => setDraft(updateTerm(draft, termIndex, { detentionBasis: value }))}
                    />
                  </Field>
                </div>
                <div className={styles.repeatHead}>
                  <h3>Rate tiers</h3>
                  <Button variant="secondary" onClick={() => setDraft(addRate(draft, termIndex))}>
                    Add rate tier
                  </Button>
                </div>
                {term.rates.map((rate, rateIndex) => {
                  const prefix = `contract_terms.${termIndex}.rates.${rateIndex}`;
                  return (
                    <div className={styles.repeat} key={`rate-${termIndex}-${rateIndex}`}>
                      <div className={styles.fieldRow}>
                        <Field id={`${base}-charge-${termIndex}-${rateIndex}`} label="Charge" error={take(`${prefix}.charge`)}>
                          <select
                            id={`${base}-charge-${termIndex}-${rateIndex}`}
                            value={rate.charge}
                            aria-invalid={take(`${prefix}.charge`) !== ""}
                            onChange={(event) =>
                              setDraft(updateRate(draft, termIndex, rateIndex, { charge: event.target.value }))
                            }
                          >
                            <option value="demurrage">Demurrage</option>
                            <option value="detention">Detention</option>
                          </select>
                        </Field>
                        <Field id={`${base}-currency-${termIndex}-${rateIndex}`} label="Currency" error={take(`${prefix}.currency`)}>
                          <input
                            id={`${base}-currency-${termIndex}-${rateIndex}`}
                            className={styles.mono}
                            value={rate.currency}
                            spellCheck={false}
                            autoComplete="off"
                            aria-invalid={take(`${prefix}.currency`) !== ""}
                            onChange={(event) =>
                              setDraft(updateRate(draft, termIndex, rateIndex, { currency: event.target.value }))
                            }
                          />
                        </Field>
                      </div>
                      <div className={styles.fieldRow}>
                        <Field id={`${base}-from-day-${termIndex}-${rateIndex}`} label="From day" error={take(`${prefix}.from_day`)}>
                          <input
                            id={`${base}-from-day-${termIndex}-${rateIndex}`}
                            type="number"
                            min={1}
                            step={1}
                            value={rate.fromDay}
                            aria-invalid={take(`${prefix}.from_day`) !== ""}
                            onChange={(event) =>
                              setDraft(updateRate(draft, termIndex, rateIndex, { fromDay: event.target.value }))
                            }
                          />
                        </Field>
                        <Field
                          id={`${base}-to-day-${termIndex}-${rateIndex}`}
                          label="To day"
                          error={take(`${prefix}.to_day`) || take(prefix)}
                          help="Leave blank for an open-ended tier."
                        >
                          <input
                            id={`${base}-to-day-${termIndex}-${rateIndex}`}
                            type="number"
                            min={1}
                            step={1}
                            value={rate.toDay}
                            aria-invalid={take(`${prefix}.to_day`) !== "" || take(prefix) !== ""}
                            onChange={(event) =>
                              setDraft(updateRate(draft, termIndex, rateIndex, { toDay: event.target.value }))
                            }
                          />
                        </Field>
                      </div>
                      <Field id={`${base}-rate-${termIndex}-${rateIndex}`} label="Rate" error={take(`${prefix}.per_day`)} help="Two decimals, such as 150.00.">
                        <input
                          id={`${base}-rate-${termIndex}-${rateIndex}`}
                          className={styles.mono}
                          value={rate.perDay}
                          inputMode="decimal"
                          spellCheck={false}
                          autoComplete="off"
                          aria-invalid={take(`${prefix}.per_day`) !== ""}
                          onChange={(event) =>
                            setDraft(updateRate(draft, termIndex, rateIndex, { perDay: event.target.value }))
                          }
                        />
                      </Field>
                      <Button variant="secondary" onClick={() => setDraft(removeRate(draft, termIndex, rateIndex))}>
                        Remove rate tier
                      </Button>
                    </div>
                  );
                })}
              </div>
            ))}
          </section>
        </>
      )}
      {saved ? <p className={styles.ok}>{state.message}</p> : null}
      {!saved && state.message !== "" ? <p className={styles.err}>{state.message}</p> : null}
      <Unmapped problems={problems} shown={shown} />
      <Button type="submit" variant="primary" disabled={pending || draft.carriers.some((carrier) => carrier.kind === "")}>
        Save settings
      </Button>
    </form>
  );
}

/** A saved carrier may stay unnamed. A new one, or one whose id changed, needs a name. */
function nameHelp(carrier: CarrierDraft): string | undefined {
  if (carrier.name.trim() !== "") return undefined;
  return carrier.savedId !== "" && carrier.savedId === carrier.id ? "Name not set" : "Required for a new carrier.";
}

function updateTerm(draft: SettingsDraft, index: number, patch: Partial<SettingsDraft["terms"][number]>): SettingsDraft {
  return {
    ...draft,
    terms: draft.terms.map((term, at) => (at === index ? { ...term, ...patch } : term)),
  };
}

function updateRate(
  draft: SettingsDraft,
  termIndex: number,
  rateIndex: number,
  patch: Partial<SettingsDraft["terms"][number]["rates"][number]>,
): SettingsDraft {
  return {
    ...draft,
    terms: draft.terms.map((term, at) =>
      at === termIndex
        ? { ...term, rates: term.rates.map((rate, index) => (index === rateIndex ? { ...rate, ...patch } : rate)) }
        : term,
    ),
  };
}

function Field({
  id,
  label,
  error = "",
  help,
  children,
}: {
  id: string;
  label: string;
  error?: string;
  help?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className={styles.fld}>
      <label htmlFor={id}>{label}</label>
      {children}
      {error !== "" ? <p className={styles.err}>{error}</p> : null}
      {error === "" && help !== undefined ? <p className={styles.help}>{help}</p> : null}
    </div>
  );
}

function BasisSelect({
  id,
  value,
  invalid,
  onChange,
}: {
  id: string;
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <select id={id} value={value} aria-invalid={invalid} onChange={(event) => onChange(event.target.value)}>
      <option value="calendar">Calendar days</option>
      <option value="business">Business days</option>
    </select>
  );
}

function SectionErrors({
  problems,
  paths,
  shown,
}: {
  problems: SettingsProblem[];
  paths: string[];
  shown: Set<string>;
}) {
  const matched = problems.filter((problem) => paths.includes(problem.path));
  for (const problem of matched) shown.add(problem.path);
  if (matched.length === 0) return null;
  return (
    <ul className={styles.problems}>
      {matched.map((problem, index) => (
        <li key={`${problem.path}:${index}`}>{problem.message}</li>
      ))}
    </ul>
  );
}

function Unmapped({ problems, shown }: { problems: SettingsProblem[]; shown: Set<string> }) {
  const rest = problems.filter((problem) => !shown.has(problem.path));
  if (rest.length === 0) return null;
  return (
    <ul className={styles.problems}>
      {rest.map((problem, index) => (
        <li key={`${problem.path}:${index}`}>
          <span>{problem.path}</span>: {problem.message}
        </li>
      ))}
    </ul>
  );
}
