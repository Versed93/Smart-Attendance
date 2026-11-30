export type AttendanceStyleCategory =
  | 'present'
  | 'absent'
  | 'medical'
  | 'exempt'
  | 'late'
  | 'other_reason'
  | 'unscanned';

export interface AttendanceStyleSpec {
  category: AttendanceStyleCategory;
  label: string;
  sheetHex: string;
  sheetBold: boolean;
  badgeClass: string;
  matrixCellClass: string;
}

const GENERIC_ABSENT_REASONS = new Set([
  'absent',
  'unexcused',
  'did not scan',
  'bulk update',
  'lecturer override',
]);

export function classifyAttendanceStyle(status: string, absenceReason?: string): AttendanceStyleSpec {
  const st = String(status || '').trim().toUpperCase();
  const reason = String(absenceReason || '').trim();
  const lowerReason = reason.toLowerCase();

  if (st === 'UNSCANNED') {
    return {
      category: 'unscanned',
      label: 'NOT SCANNED',
      sheetHex: '#000000',
      sheetBold: false,
      badgeClass: 'bg-amber-50 text-amber-700 border border-amber-300',
      matrixCellClass: 'text-gray-300 hover:bg-gray-100 hover:text-gray-600',
    };
  }

  if (st === 'P') {
    return {
      category: 'present',
      label: 'PRESENT',
      sheetHex: '#000000',
      sheetBold: false,
      badgeClass: 'bg-green-100 text-green-800 border border-green-200',
      matrixCellClass: 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100',
    };
  }

  if (
    st === 'M' ||
    /\b(mc|medical|sick|clinic|hospital|ill|fever|doctor)\b/i.test(lowerReason)
  ) {
    return {
      category: 'medical',
      label: st === 'A' ? 'ABSENT · MEDICAL' : 'MEDICAL',
      sheetHex: '#D97706',
      sheetBold: true,
      badgeClass: 'bg-amber-100 text-amber-800 border border-amber-300',
      matrixCellClass: 'bg-amber-50 text-amber-700 font-extrabold hover:bg-amber-100',
    };
  }

  if (
    st === 'E' ||
    /\b(exempt|approved|official|duty|leave|permission|excused|competition|represent|event|conference)\b/i.test(lowerReason)
  ) {
    return {
      category: 'exempt',
      label: st === 'A' ? 'ABSENT · EXEMPT' : 'EXEMPT',
      sheetHex: '#2563EB',
      sheetBold: true,
      badgeClass: 'bg-blue-100 text-blue-800 border border-blue-300',
      matrixCellClass: 'bg-blue-50 text-blue-700 font-extrabold hover:bg-blue-100',
    };
  }

  if (
    st === 'L' ||
    /\b(late|tardy|delay)\b/i.test(lowerReason)
  ) {
    return {
      category: 'late',
      label: st === 'L' ? 'LATE' : 'ABSENT · LATE',
      sheetHex: '#7C3AED',
      sheetBold: true,
      badgeClass: 'bg-purple-100 text-purple-800 border border-purple-300',
      matrixCellClass: 'bg-purple-50 text-purple-700 font-extrabold hover:bg-purple-100',
    };
  }

  const isGenericAbsent = !reason || GENERIC_ABSENT_REASONS.has(lowerReason);
  if (!isGenericAbsent) {
    return {
      category: 'other_reason',
      label: st === 'A' ? 'ABSENT · EXCUSED' : `${st} · REASON`,
      sheetHex: '#0D9488',
      sheetBold: true,
      badgeClass: 'bg-teal-100 text-teal-800 border border-teal-300',
      matrixCellClass: 'bg-teal-50 text-teal-700 font-extrabold hover:bg-teal-100',
    };
  }

  if (st === 'A') {
    return {
      category: 'absent',
      label: 'ABSENT',
      sheetHex: '#FF0000',
      sheetBold: true,
      badgeClass: 'bg-red-100 text-red-700 border border-red-200 font-extrabold',
      matrixCellClass: 'bg-red-50 text-red-600 font-extrabold hover:bg-red-100',
    };
  }

  return {
    category: 'other_reason',
    label: st || 'OTHER',
    sheetHex: '#0D9488',
    sheetBold: true,
    badgeClass: 'bg-teal-100 text-teal-800 border border-teal-300',
    matrixCellClass: 'bg-teal-50 text-teal-700 font-extrabold hover:bg-teal-100',
  };
}
