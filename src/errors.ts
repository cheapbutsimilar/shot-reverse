/**
 * Typed errors with stable machine-readable codes. The CLI maps every code to a
 * distinct non-zero exit status; the MCP server returns the code in the tool error.
 */
export const EXIT_CODES = {
  INTERNAL: 1,
  USAGE: 2,
  INPUT_NOT_FOUND: 3,
  FFMPEG_MISSING: 4,
  UNSUPPORTED_CODEC: 5,
  FFMPEG_FAILED: 6,
  INVALID_RECIPE: 7,
  VISION_FAILED: 8,
} as const;

export type ErrorCode = keyof typeof EXIT_CODES;

export class ShotReverseError extends Error {
  readonly code: ErrorCode;
  readonly hint?: string;

  constructor(code: ErrorCode, message: string, options?: { hint?: string; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ShotReverseError";
    this.code = code;
    this.hint = options?.hint;
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }
}

export function toShotReverseError(err: unknown): ShotReverseError {
  if (err instanceof ShotReverseError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ShotReverseError("INTERNAL", message, { cause: err });
}
