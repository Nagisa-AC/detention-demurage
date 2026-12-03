"use client";

import { startTransition, useActionState, useEffect, useRef, type FormEvent } from "react";

/**
 * useActionState for a form that keeps what staff typed and chose when the action refuses.
 *
 * React resets a form after an action passed as `<form action>` finishes, whatever the action returned,
 * so an error used to show above emptied fields and unselected choices. Here the submit is taken over in
 * onSubmit and dispatched in a transition, which React does not follow with a reset. `action` stays on the
 * form so the server-rendered form still posts before the page has loaded its script.
 *
 * `cleared` says which results count as a success. The form is reset only after one of those.
 */
export function useKeptForm<State>(
  run: (previous: Awaited<State>, formData: FormData) => State | Promise<State>,
  initial: Awaited<State>,
  cleared?: (state: Awaited<State>) => boolean,
) {
  const [state, action, pending] = useActionState(run, initial);
  const ref = useRef<HTMLFormElement>(null);
  const last = useRef(state);
  useEffect(() => {
    if (state === last.current) return;
    last.current = state;
    if (cleared?.(state) === true) ref.current?.reset();
  }, [state, cleared]);
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const data = new FormData(event.currentTarget, submitter);
    startTransition(() => action(data));
  };
  return [state, { ref, action, onSubmit }, pending] as const;
}
