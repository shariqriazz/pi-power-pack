import { Type, type TUnsafe } from "typebox";

/**
 * `{ type: "string", enum: [...] }` typed for TypeBox's `Static`, the same shape pi-ai's
 * StringEnum produced. pi-ai 1.8.0 builds its own on pi-schema, which `Type.Object`
 * cannot infer, so extensions build theirs with the TypeBox they already use.
 */
export function StringEnum<T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}
