import { workspaceVarNames, type WorkspaceTokens } from "./tokens";

/** The portal workspace's variables as one CSS rule, such as `:root{--ws-paper:...}`, for a page-level <style>. */
export function workspaceCss(selector: string, tokens: WorkspaceTokens): string {
  const declarations = (Object.keys(workspaceVarNames) as (keyof WorkspaceTokens)[]).map((key) => `${workspaceVarNames[key]}:${tokens[key]}`);
  return `${selector}{${declarations.join(";")}}`;
}
