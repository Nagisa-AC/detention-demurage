// @vitest-environment jsdom
import { act, createElement, type FormEvent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";
import { Field } from "./field";
import styles from "./styles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function render(node: ReactNode): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(node));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function one<T extends Element>(scope: ParentNode, selector: string): T {
  const found = scope.querySelector<T>(selector);
  if (found === null) throw new Error(`Missing ${selector}`);
  return found;
}

describe("Button", () => {
  it("fires a click handler", () => {
    const onClick = vi.fn();
    const view = render(createElement(Button, { variant: "primary", onClick }, "Save"));
    act(() => one<HTMLButtonElement>(view, "button").click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("passes native and aria attributes through and merges the class", () => {
    const view = render(
      createElement(
        Button,
        {
          variant: "secondary",
          name: "intent",
          value: "save",
          form: "other-form",
          className: "extra",
          "aria-label": "Save the invoice",
          "aria-describedby": "save-note",
          "data-testid": "save",
        } as Parameters<typeof Button>[0],
        "Save",
      ),
    );
    const button = one<HTMLButtonElement>(view, "button");
    expect(button.getAttribute("name")).toBe("intent");
    expect(button.getAttribute("value")).toBe("save");
    expect(button.getAttribute("form")).toBe("other-form");
    expect(button.getAttribute("aria-label")).toBe("Save the invoice");
    expect(button.getAttribute("aria-describedby")).toBe("save-note");
    expect(button.getAttribute("data-testid")).toBe("save");
    expect(button.className.split(" ")).toEqual([styles.button, styles.buttonSecondary, "extra"]);
    expect(button.type).toBe("button");
  });

  it("submits its form when it is a submit button, with its name and value", () => {
    const submitted: string[] = [];
    const view = render(
      createElement(
        "form",
        {
          onSubmit: (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget, (event.nativeEvent as SubmitEvent).submitter);
            submitted.push(String(data.get("intent")));
          },
        },
        createElement(Button, { variant: "primary", type: "submit", name: "intent", value: "approve" }, "Approve"),
      ),
    );
    act(() => one<HTMLButtonElement>(view, "button").click());
    expect(submitted).toEqual(["approve"]);
  });

  it("does not submit when disabled", () => {
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    const view = render(
      createElement(
        "form",
        { onSubmit },
        createElement(Button, { variant: "primary", type: "submit", disabled: true }, "Approve"),
      ),
    );
    act(() => one<HTMLButtonElement>(view, "button").click());
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("Field", () => {
  it("passes native, aria, and event props to a text input", () => {
    const onBlur = vi.fn();
    const onChange = vi.fn();
    const view = render(
      createElement(Field, {
        kind: "text",
        label: "Email",
        name: "email",
        hint: "We send the letter here",
        required: true,
        autoComplete: "email",
        inputMode: "email",
        disabled: true,
        "aria-describedby": "outside-note",
        "aria-label": "Contact email",
        onBlur,
        onChange,
      } as Parameters<typeof Field>[0]),
    );
    const input = one<HTMLInputElement>(view, "input");
    expect(input.required).toBe(true);
    expect(input.disabled).toBe(true);
    expect(input.getAttribute("autocomplete")).toBe("email");
    expect(input.getAttribute("inputmode")).toBe("email");
    expect(input.getAttribute("aria-label")).toBe("Contact email");
    const hint = one<HTMLElement>(view, "p");
    expect(input.getAttribute("aria-describedby")).toBe(`outside-note ${hint.id}`);
    act(() => {
      input.disabled = false;
      input.focus();
      input.blur();
    });
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it("calls a native change handler with the event", () => {
    const seen: string[] = [];
    const view = render(
      createElement(Field, {
        kind: "text",
        label: "Invoice number",
        name: "invoice",
        onChange: (event) => seen.push(event.target.value),
      }),
    );
    const input = one<HTMLInputElement>(view, "input");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "SL-88407");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(seen).toEqual(["SL-88407"]);
  });

  it("passes props to a select and a checkbox", () => {
    const onFocus = vi.fn();
    const view = render(
      createElement(
        "div",
        null,
        createElement(Field, {
          kind: "select",
          label: "Carrier",
          name: "carrier",
          options: [{ value: "a", label: "A" }],
          required: true,
          autoComplete: "off",
          "aria-label": "Carrier name",
          onFocus,
        }),
        createElement(Field, {
          kind: "checkbox",
          label: "Findings only",
          name: "findings",
          required: true,
          disabled: true,
          "aria-label": "Show findings only",
        }),
      ),
    );
    const select = one<HTMLSelectElement>(view, "select");
    expect(select.required).toBe(true);
    expect(select.getAttribute("autocomplete")).toBe("off");
    expect(select.getAttribute("aria-label")).toBe("Carrier name");
    act(() => select.focus());
    expect(onFocus).toHaveBeenCalledTimes(1);
    const box = one<HTMLInputElement>(view, 'input[type="checkbox"]');
    expect(box.required).toBe(true);
    expect(box.disabled).toBe(true);
    expect(box.getAttribute("aria-label")).toBe("Show findings only");
  });

  it("keeps the error on aria-invalid and aria-describedby", () => {
    const view = render(
      createElement(Field, { kind: "text", label: "Date", name: "date", error: "That date is missing" }),
    );
    const input = one<HTMLInputElement>(view, "input");
    const error = one<HTMLElement>(view, "p");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
  });

  it("blocks submission while a required field is empty, then submits once it is filled", () => {
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    const view = render(
      createElement(
        "form",
        { onSubmit },
        createElement(Field, { kind: "text", label: "Invoice number", name: "invoice", required: true }),
        createElement(Button, { variant: "primary", type: "submit" }, "Save"),
      ),
    );
    const input = one<HTMLInputElement>(view, "input");
    const button = one<HTMLButtonElement>(view, "button");
    expect(input.validity.valueMissing).toBe(true);
    act(() => button.click());
    expect(onSubmit).not.toHaveBeenCalled();
    act(() => {
      input.value = "SL-88407";
    });
    act(() => button.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  // jsdom does not move focus on a label click. The PR checks focus in Chromium.
  it("ties each label to its control, so clicking the label reaches the control", () => {
    const view = render(
      createElement(
        "div",
        null,
        createElement(Field, { kind: "text", label: "Invoice number", name: "invoice" }),
        createElement(Field, { kind: "checkbox", label: "Findings only", name: "findings" }),
      ),
    );
    const labels = view.querySelectorAll("label");
    const input = one<HTMLInputElement>(view, 'input[name="invoice"]');
    const box = one<HTMLInputElement>(view, 'input[name="findings"]');
    expect(labels[0]?.control).toBe(input);
    expect(labels[1]?.control).toBe(box);
    act(() => labels[1]?.click());
    expect(box.checked).toBe(true);
  });

  it("uses a passed id for the label", () => {
    const view = render(createElement(Field, { kind: "text", label: "Invoice number", name: "invoice", id: "invoice-id" }));
    expect(one<HTMLLabelElement>(view, "label").htmlFor).toBe("invoice-id");
    expect(one<HTMLInputElement>(view, "input").id).toBe("invoice-id");
  });
});
