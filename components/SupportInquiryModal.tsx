import React, { useEffect, useState } from 'react';
import type { SupportInquiry, SupportInquiryCategory } from '../types';
import { formatDateTimeDDMMYYYY } from '../utils/dateFormat';
import { CheckCircleIcon } from './icons/CheckCircleIcon';
import { XMarkIcon } from './icons/XMarkIcon';

export interface SubmitSupportInquiryPayload {
  senderName: string;
  senderContact: string;
  senderRole: 'student' | 'lecturer' | 'visitor';
  category: SupportInquiryCategory;
  subject: string;
  message: string;
}

export interface SubmitSupportInquiryResult {
  success: boolean;
  referenceCode?: string;
  message?: string;
}

interface SupportInquiryModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultRole?: 'student' | 'lecturer' | 'visitor';
  defaultName?: string;
  defaultContact?: string;
  supportEmail?: string;
  myTickets?: SupportInquiry[];
  showMyTicketsTab?: boolean;
  onSubmitInquiry?: (payload: SubmitSupportInquiryPayload) => Promise<SubmitSupportInquiryResult>;
}

const CATEGORY_OPTIONS: Array<{ value: SupportInquiryCategory; label: string }> = [
  { value: 'general', label: 'General Inquiry' },
  { value: 'qr_attendance', label: 'QR / Attendance Issue' },
  { value: 'account_help', label: 'Account / Activation Help' },
  { value: 'technical', label: 'Technical / Bug Report' },
  { value: 'feedback', label: 'Comment / Feedback' },
];

export const SupportInquiryModal: React.FC<SupportInquiryModalProps> = ({
  isOpen,
  onClose,
  defaultRole = 'visitor',
  defaultName = '',
  defaultContact = '',
  supportEmail = 'support@smartattend.plus',
  myTickets = [],
  showMyTicketsTab = false,
  onSubmitInquiry,
}) => {
  const [activeTab, setActiveTab] = useState<'new' | 'tickets'>('new');
  const [senderName, setSenderName] = useState(defaultName);
  const [senderContact, setSenderContact] = useState(defaultContact);
  const [category, setCategory] = useState<SupportInquiryCategory>('general');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [submittedReceipt, setSubmittedReceipt] = useState<{
    referenceCode: string;
    message: string;
  } | null>(null);

  const officialEmail = supportEmail.trim() || 'support@smartattend.plus';
  const canViewMyTickets = showMyTicketsTab || myTickets.length > 0;

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab('new');
    setSenderName(defaultName);
    setSenderContact(defaultContact);
    setCategory('general');
    setSubject('');
    setMessage('');
    setErrorMessage('');
    setSubmittedReceipt(null);
  }, [isOpen, defaultName, defaultContact]);

  if (!isOpen) return null;

  const submitToServer = async (
    payload: SubmitSupportInquiryPayload
  ): Promise<SubmitSupportInquiryResult> => {
    if (onSubmitInquiry) {
      return onSubmitInquiry(payload);
    }
    try {
      const res = await fetch('/api/support/inquiries', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'SmartAttendance',
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return {
          success: false,
          message: data?.message || data?.error || 'Could not submit inquiry right now.',
        };
      }
      return {
        success: true,
        referenceCode: data?.inquiry?.referenceCode,
        message: data?.message || `Your inquiry has been received by Support Desk (${officialEmail}).`,
      };
    } catch {
      return {
        success: false,
        message: 'Network error while sending your message. Please try again.',
      };
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const cleanName = senderName.trim();
    const cleanContact = senderContact.trim();
    const cleanSubject = subject.trim();
    const cleanMessage = message.trim();

    if (cleanName.length < 2) {
      setErrorMessage('Please enter your name (at least 2 characters).');
      return;
    }
    if (cleanSubject.length < 2) {
      setErrorMessage('Please enter a short subject for your inquiry.');
      return;
    }
    if (cleanMessage.length < 3) {
      setErrorMessage('Please enter your comment or inquiry details.');
      return;
    }

    setErrorMessage('');
    setIsSubmitting(true);
    try {
      const res = await submitToServer({
        senderName: cleanName,
        senderContact: cleanContact,
        senderRole: defaultRole,
        category,
        subject: cleanSubject,
        message: cleanMessage,
      });
      if (!res.success) {
        setErrorMessage(res.message || 'Unable to deliver inquiry.');
        return;
      }
      setSubmittedReceipt({
        referenceCode: res.referenceCode || 'SUP-DESK',
        message:
          res.message ||
          `Your request has been logged in our Support Desk (${officialEmail}).`,
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/70 backdrop-blur-md z-[150] flex items-center justify-center p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="support-inquiry-modal-title"
    >
      <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl p-5 sm:p-7 relative flex flex-col max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3 mb-4">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-widest text-indigo-700 mb-1">
              Official Support Desk
            </p>
            <h2
              id="support-inquiry-modal-title"
              className="text-xl sm:text-2xl font-bold text-gray-900 tracking-tight"
            >
              Support &amp; Inquiries
            </h2>
            <p className="text-xs font-medium text-gray-500 mt-1 leading-relaxed">
              Submit a ticket below or email{' '}
              <a
                href={`mailto:${officialEmail}`}
                className="font-bold text-indigo-600 hover:underline"
              >
                {officialEmail}
              </a>{' '}
              directly — every request routes straight to our Support dashboard.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Support & Inquiries modal"
            className="w-9 h-9 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-500 hover:text-gray-800 flex items-center justify-center shrink-0 transition-colors"
          >
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        {canViewMyTickets && (
          <div className="flex items-center gap-1.5 bg-gray-100 p-1 rounded-xl mb-4">
            <button
              type="button"
              onClick={() => setActiveTab('new')}
              className={`flex-1 py-2 px-3 rounded-lg text-[11px] font-bold uppercase tracking-wider transition-all ${
                activeTab === 'new'
                  ? 'bg-white text-gray-900 shadow-sm'
                  : 'text-gray-500 hover:text-gray-800'
              }`}
            >
              New Request
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('tickets')}
              className={`flex-1 py-2 px-3 rounded-lg text-[11px] font-bold uppercase tracking-wider transition-all ${
                activeTab === 'tickets'
                  ? 'bg-white text-gray-900 shadow-sm'
                  : 'text-gray-500 hover:text-gray-800'
              }`}
            >
              My Tickets ({myTickets.length})
            </button>
          </div>
        )}

        {activeTab === 'tickets' && canViewMyTickets ? (
          <div className="space-y-3">
            {myTickets.length === 0 ? (
              <div className="bg-gray-50 border border-gray-100 rounded-2xl p-6 text-center space-y-1.5">
                <p className="text-xs font-bold text-gray-700">No support tickets submitted yet</p>
                <p className="text-[11px] text-gray-500">
                  Tickets sent from this account or from your registered email to {officialEmail} will appear here.
                </p>
              </div>
            ) : (
              myTickets.map((ticket) => (
                <div
                  key={ticket.id}
                  className="rounded-2xl border border-gray-200 bg-gray-50/70 p-4 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-mono font-bold text-indigo-700 bg-indigo-100 px-2 py-0.5 rounded-md">
                        {ticket.referenceCode}
                      </span>
                      <span
                        className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md ${
                          ticket.status === 'resolved'
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {ticket.status}
                      </span>
                    </div>
                    <span className="text-[10px] font-semibold text-gray-400 tabular-nums">
                      {formatDateTimeDDMMYYYY(ticket.createdAt)}
                    </span>
                  </div>
                  <h4 className="text-xs font-bold text-gray-900">{ticket.subject}</h4>
                  <p className="text-xs text-gray-600 whitespace-pre-wrap leading-relaxed">
                    {ticket.message}
                  </p>
                  {ticket.adminReply && (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 space-y-1">
                      <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-emerald-800">
                        <span>Support Reply</span>
                        {ticket.repliedAt && (
                          <span className="tabular-nums opacity-75">
                            {formatDateTimeDDMMYYYY(ticket.repliedAt)}
                          </span>
                        )}
                      </div>
                      <p className="text-xs font-semibold text-emerald-950 whitespace-pre-wrap">
                        {ticket.adminReply}
                      </p>
                    </div>
                  )}
                </div>
              ))
            )}
            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={onClose}
                className="px-5 py-2.5 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold uppercase tracking-wider transition-all"
              >
                Close
              </button>
            </div>
          </div>
        ) : submittedReceipt ? (
          <div className="py-4 text-center space-y-5">
            <div className="w-16 h-16 bg-emerald-100 text-emerald-600 rounded-2xl flex items-center justify-center mx-auto">
              <CheckCircleIcon className="w-10 h-10" />
            </div>
            <div className="space-y-1.5">
              <h3 className="text-lg font-bold text-gray-900">Ticket Logged in Support Desk</h3>
              <p className="text-xs font-medium text-gray-600 leading-relaxed max-w-sm mx-auto">
                {submittedReceipt.message}
              </p>
            </div>
            <div className="bg-gray-50 border border-gray-200 rounded-2xl p-4 inline-block min-w-[220px]">
              <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">
                Ticket Reference
              </p>
              <p className="text-lg font-mono font-black text-indigo-700 tracking-wider mt-1">
                {submittedReceipt.referenceCode}
              </p>
            </div>
            <div className="flex flex-col sm:flex-row gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => {
                  setSubmittedReceipt(null);
                  setSubject('');
                  setMessage('');
                  setErrorMessage('');
                }}
                className="flex-1 py-3 px-4 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-xs font-bold text-gray-700 uppercase tracking-wider transition-all"
              >
                Send Another
              </button>
              <button
                type="button"
                onClick={onClose}
                className="flex-1 py-3 px-4 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold uppercase tracking-wider transition-all"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-[10px] font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">
                Inquiry Topic
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as SupportInquiryCategory)}
                className="w-full rounded-xl border-2 border-gray-100 bg-gray-50 px-3.5 py-2.5 text-xs font-bold text-gray-800 outline-none focus:bg-white focus:border-indigo-500 transition-all"
              >
                {CATEGORY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">
                  Your Name
                </label>
                <input
                  type="text"
                  value={senderName}
                  onChange={(e) => {
                    setSenderName(e.target.value);
                    setErrorMessage('');
                  }}
                  placeholder="Full name"
                  maxLength={100}
                  required
                  className="w-full rounded-xl border-2 border-gray-100 bg-gray-50 px-3.5 py-2.5 text-xs font-semibold text-gray-900 outline-none focus:bg-white focus:border-indigo-500 transition-all"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">
                  Email (for reply updates) or ID
                </label>
                <input
                  type="text"
                  value={senderContact}
                  onChange={(e) => setSenderContact(e.target.value)}
                  placeholder="name@university.edu or Student ID"
                  maxLength={140}
                  className="w-full rounded-xl border-2 border-gray-100 bg-gray-50 px-3.5 py-2.5 text-xs font-semibold text-gray-900 outline-none focus:bg-white focus:border-indigo-500 transition-all"
                />
              </div>
            </div>

            <div>
              <label className="block text-[10px] font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">
                Subject
              </label>
              <input
                type="text"
                value={subject}
                onChange={(e) => {
                  setSubject(e.target.value);
                  setErrorMessage('');
                }}
                placeholder="Brief summary of your question or issue"
                maxLength={140}
                required
                className="w-full rounded-xl border-2 border-gray-100 bg-gray-50 px-3.5 py-2.5 text-xs font-semibold text-gray-900 outline-none focus:bg-white focus:border-indigo-500 transition-all"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5 ml-1">
                <label className="block text-[10px] font-bold text-gray-400 uppercase tracking-widest">
                  Message Details
                </label>
                <span className="text-[10px] font-semibold text-gray-400 tabular-nums">
                  {message.length}/2000
                </span>
              </div>
              <textarea
                value={message}
                onChange={(e) => {
                  setMessage(e.target.value);
                  setErrorMessage('');
                }}
                placeholder={`Describe your inquiry or email ${officialEmail} directly...`}
                maxLength={2000}
                rows={4}
                required
                className="w-full rounded-2xl border-2 border-gray-100 bg-gray-50 px-3.5 py-3 text-xs font-medium text-gray-900 outline-none focus:bg-white focus:border-indigo-500 transition-all resize-y min-h-[104px]"
              />
            </div>

            {errorMessage && (
              <p
                role="alert"
                className="text-xs font-bold text-red-600 bg-red-50 border border-red-200 rounded-xl px-3.5 py-2.5"
              >
                {errorMessage}
              </p>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold uppercase tracking-wider transition-all"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-bold uppercase tracking-wider shadow-sm transition-all flex items-center gap-2"
              >
                {isSubmitting ? 'Sending...' : 'Submit Ticket'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
