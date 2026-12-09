// Structured JSON logging helpers for Workers Logs.
// Keep error serialization safe so logging never throws or drops an event.

export function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error ?? "");
}

function safeJsonLine(payload) {
  try {
    return JSON.stringify(payload);
  } catch {
    return JSON.stringify({
      event: String(payload?.event || "log_serialization_error"),
      error: "Failed to serialize log payload",
    });
  }
}

export function logInfo(event, fields = {}) {
  console.log(safeJsonLine({ event, ...(fields && typeof fields === "object" ? fields : {}) }));
}

export function logWarn(event, fields = {}) {
  console.warn(safeJsonLine({ event, ...(fields && typeof fields === "object" ? fields : {}) }));
}

export function logError(event, error, fields = {}) {
  const isPlainObject =
    error !== null &&
    typeof error === "object" &&
    !(error instanceof Error) &&
    Object.getPrototypeOf(error) === Object.prototype;

  if (isPlainObject && (!fields || Object.keys(fields).length === 0)) {
    console.error(safeJsonLine({ event, ...error }));
    return;
  }

  const extra = fields && typeof fields === "object" ? fields : {};
  const errorFields =
    error !== undefined && error !== null
      ? {
          error: errorMessage(error),
          ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
        }
      : {};
  console.error(safeJsonLine({ event, ...extra, ...errorFields }));
}
