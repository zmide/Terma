export function downloadLink(url: string, filename: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  // Keep the click in the document so native download listeners can retain the
  // suggested filename before the short-lived anchor and blob are released.
  document.body.append(link);
  try { link.click(); }
  finally { link.remove(); }
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  try { downloadLink(url, filename); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
