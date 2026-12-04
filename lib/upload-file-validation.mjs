/**
 * @param {FormDataEntryValue | null} value
 * @returns {value is File}
 */
export function isUploadedFile(value) {
  // FormDataEntryValue is exactly string | File; rejecting null and strings
  // narrows the actual FormData value to File without relying on a global File
  // constructor that is absent in some supported Node.js versions.
  return value !== null && typeof value !== "string";
}
