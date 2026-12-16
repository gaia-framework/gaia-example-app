export function stripTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end--;
  }
  return value.slice(0, end);
}

// Only opaque identifiers belong in the run and approval routes.
export function runPathId(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Expected a run or approval ID in the API response.");
  }
  return value;
}
