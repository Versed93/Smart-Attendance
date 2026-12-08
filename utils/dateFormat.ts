export function formatDateDDMMYYYY(input?: number | string | Date | null): string {
  if (input === null || input === undefined || input === '') return '-';
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const isoDateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoDateOnly) {
      return `${isoDateOnly[3]}/${isoDateOnly[2]}/${isoDateOnly[1]}`;
    }
    const alreadyDdMmYyyy = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (alreadyDdMmYyyy) {
      return trimmed;
    }
  }
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return typeof input === 'string' ? input : '-';
  }
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

export function formatDateTimeDDMMYYYY(
  input?: number | string | Date | null,
  options?: { hour12?: boolean; includeSeconds?: boolean }
): string {
  if (input === null || input === undefined || input === '') return '-';
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return typeof input === 'string' ? input : '-';
  }
  const datePart = formatDateDDMMYYYY(date);
  const timePart = date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    ...(options?.includeSeconds ? { second: '2-digit' } : {}),
    ...(options?.hour12 !== undefined ? { hour12: options.hour12 } : {}),
  });
  return `${datePart}, ${timePart}`;
}
