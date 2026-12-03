// DESIGN §14. Starting a Workflow instance id that already exists throws a
// plain Error whose only marker is the code in its message (spike C):
//   WorkflowError: (instance.already_exists) Workflow instance with id "…" already exists
// There is no typed error class. Only Error instances match: a missed match
// is rethrown and retried, while a false match would hide a real failure
// until reconcile notices (§14).

const CODE = "(instance.already_exists)";

export function isAlreadyExistsError(e: unknown): boolean {
  return e instanceof Error && e.message.includes(CODE);
}
