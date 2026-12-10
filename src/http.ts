import type { ZodError } from "zod";

export function validationError(error: ZodError): {
  code: "VALIDATION_ERROR";
  error: string;
  details: { path: string; message: string }[];
} {
  return {
    code: "VALIDATION_ERROR",
    error: "Invalid request",
    details: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
  };
}

export function parseId(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9][0-9]{0,9}$/.test(value)) return undefined;
  const id = Number(value);
  return id <= 2147483647 ? id : undefined;
}
