import * as v from "valibot";

export function parse<TSchema extends v.GenericSchema>(
  schema: TSchema,
  input: unknown,
  what: string,
): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, input);
  if (!result.success) throw new Error(`Invalid ${what}:\n${v.summarize(result.issues)}`);
  return result.output;
}
