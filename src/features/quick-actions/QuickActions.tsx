import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { FormGrid, FormSubsection, LONG_FIELD } from '@/components/crm/form-section';
import { CALL_RESULTS, type CallResult } from '@/config/callResults';
import type { CallSlotKey, ZaloTemplate } from '@/config/followup';
import { type CallSource, installCallSource } from '@/data/callSource';
import { useRepositoryAccount } from '@/data/hooks';
import type { RepositoryAccount } from '@/data/repositories/session';
import { type CallAttempt, type Customer, callAttemptsOf } from '@/domain/customer';
import { appendInteractionPatch, createInteraction } from '@/domain/customer/interactions';
import { customerInterestTier, interestLevelForTier, withInterestRule } from '@/domain/customer/interest';
import { canLogHistory } from '@/domain/customer/teamEdit';
import type { ScheduleSuggestion } from '@/domain/followup';
import { AiNoteReview } from '@/features/ai/AiNoteReview';
import { AiZaloDraft } from '@/features/ai/AiZaloDraft';
import { canClassify, DropReasonFields } from '@/features/leads/ClassifySheet';
import { disqualifyLead, type LeadDropReason, qualifyLead } from '@/features/leads/model';
import { useToast } from '@/ui/Toast';
import { InteractionRecorder } from './interactions';
import { InterestTierPicker } from './interest-picker';
import { Button, IconButton, Input, OutcomePicker, ActionSheet as Sheet, SlotPicker, Textarea } from './kit';
import {
  type CallDraft,
  callDraftOf,
  callDuration,
  callSuggestion,
  initialCallResult,
  initialSchedule,
  localDay,
  type NextMode,
  nextModeFor,
  saveCall,
  scheduleFor,
  schedulePatch,
  slotFor,
} from './model';
import { actionStore, clearQuickAction, openQuickAction, type QuickAction } from './store';
import { useZaloCountdown } from './useZaloCountdown';
import { appendVoiceTranscript, VoiceNoteInput, type VoiceNoteInputHandle, voiceNotePreview } from './voice';
import { contactPhones, copyAndOpenZalo, defaultTemplates } from './zalo';

const FIELD =
  'h-11 w-full rounded-sm border border-input bg-surface-100 px-3 text-body text-ink focus-visible:outline-2 focus-visible:outline-ion';

export { openQuickAction } from './store';

/** Khách mình: mọi thao tác. Khách đã giao/khách nhóm (D-032): chỉ ghi kết quả cuộc gọi và ghi chú. */
function mayOpen(c: Customer, kind: string, userId: string) {
  if (!c.archived_at && c.owner_id === userId) return true;
  return (kind === 'outcome' || kind === 'note') && canLogHistory(c, userId);
}

/** Reusable on rows, detail action bars and calling sessions. Does not require navigation. */
export function useCall(c: Customer) {
  return () => openQuickAction(c.id, 'call');
}
export function QuickActionButtons({ customer }: { customer: Customer }) {
  const account = useRepositoryAccount();
  const writable = !!account && customer.owner_id === account.sync.local.userId && !customer.archived_at;
  // D-032: khách đã giao/khách nhóm vẫn ghi chú được; Gọi, Zalo, Hẹn chỉ người phụ trách.
  const loggable = !!account && canLogHistory(customer, account.sync.local.userId);
  return (
    <fieldset className="flex flex-wrap gap-2" aria-label={`Hành động cho ${customer.full_name}`}>
      <legend className="sr-only">Hành động cho {customer.full_name}</legend>
      {(
        [
          ['call', 'call', 'Gọi'],
          ['zalo', 'message', 'Zalo'],
          ['note', 'note', 'Ghi chú'],
          ['schedule', 'call_sched', 'Hẹn'],
        ] as const
      ).map(([kind, icon, label]) => (
        <IconButton
          key={kind}
          icon={icon}
          label={label}
          disabled={kind === 'note' ? !loggable : !writable}
          onClick={() => openQuickAction(customer.id, kind)}
        />
      ))}
      {account && <InteractionRecorder account={account} customer={customer} trigger />}
    </fieldset>
  );
}

/** Calls stay in their original aggregate; completed calls can be corrected by their owner (D-032: or a follower). */
export function CallHistoryActions({ customer }: { customer: Customer }) {
  const account = useRepositoryAccount();
  if (!account || !canLogHistory(customer, account.sync.local.userId)) return null;
  const calls = callAttemptsOf(customer);
  return (
    <section className="flex flex-col gap-2" aria-label={`Nhật ký cuộc gọi ${customer.full_name}`}>
      <h3 className="text-caption text-ink-muted">Nhật ký cuộc gọi</h3>
      {calls.map((attempt) => {
        const pending = !attempt.result;
        const when = new Date(attempt.at).toLocaleString('vi-VN', {
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
        const result = attempt.result
          ? (CALL_RESULTS[attempt.result as CallResult] ?? attempt.result)
          : 'Chưa ghi kết quả';
        return (
          <Button
            key={`${attempt.at}:${attempt.device_id ?? ''}`}
            variant="secondary"
            // Nút kit cao cố định + không xuống dòng: mở cho chữ giãn tối đa 2 dòng (Curtis 29/10).
            className="h-auto min-h-11 w-full justify-start whitespace-normal py-2"
            onClick={() => openQuickAction(customer.id, 'outcome', callDraftOf(attempt))}
          >
            <span className="w-full break-words text-left [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2] overflow-hidden">
              {pending ? 'Ghi kết quả' : 'Sửa kết quả'} cuộc gọi · {when} · {result}
            </span>
          </Button>
        );
      })}
    </section>
  );
}
type Active = {
  customerId: string;
  kind: QuickAction | 'phone';
  intent?: 'call' | 'zalo';
  draft?: CallDraft;
  serial: number;
};
/** Mounted once within the app ToastProvider; owns bridge lifetime, dialogs and account isolation. */
export function QuickActionsHost({
  onZaloSent,
}: {
  onZaloSent?: (customer: Customer, text: string, templateId: string) => void;
}) {
  const account = useRepositoryAccount();
  const request = useSyncExternalStore(actionStore.subscribe, actionStore.get, actionStore.get);
  const [active, setActive] = useState<Active | null>(null);
  const source = useRef<CallSource | null>(null);
  const serial = useRef(0);
  const toast = useToast();
  const [phone, setPhone] = useState('');
  const [zaloReturn, setZaloReturn] = useState(false);
  const waitingZalo = useRef(false);
  useEffect(() => {
    clearQuickAction();
    setActive(null);
    waitingZalo.current = false;
    setZaloReturn(false);
    if (!account) return;
    const onPending = (id: string, attempt?: CallAttempt, estimateSec?: number) => {
      if (account.sync.local.isClosed) return;
      // Never replace an open draft. Pending device calls remain available on the route.
      if (document.querySelector('[role="dialog"][data-state="open"]')) return;
      openQuickAction(id, 'outcome', {
        at: attempt?.at ?? new Date().toISOString(),
        duration: attempt?.duration,
        origin: attempt?.origin ?? 'manual',
        device_id: attempt?.device_id ?? undefined,
        direction: attempt?.direction ?? undefined,
        editAt: attempt?.at ?? undefined,
        estimateSec,
      });
    };
    const bridge = installCallSource(account, onPending, { syncOnStart: true });
    source.current = bridge;
    return () => {
      bridge.dispose();
      source.current = null;
      clearQuickAction();
    };
  }, [account]);
  useEffect(() => {
    if (!request || !account || account.sync.local.isClosed) return;
    const c = account.customers.getSnapshot().find((c) => c.id === request.customerId);
    if (!c || !mayOpen(c, request.kind, account.sync.local.userId)) {
      toast({ title: 'Khách này chỉ được xem.' });
      clearQuickAction();
      return;
    }
    const numbers = contactPhones(c);
    serial.current++;
    if (request.kind === 'call' || request.kind === 'zalo') {
      if (c.contact_prefs?.do_not_contact) {
        toast({ title: 'Khách yêu cầu không liên hệ', description: c.contact_prefs.dnc_reason || undefined });
        clearQuickAction();
        return;
      }
      if (!numbers.length) {
        toast({ title: 'Khách chưa có số điện thoại dùng được.' });
        clearQuickAction();
        return;
      }
      setPhone(numbers[0] ?? '');
      if (numbers.length > 1) {
        setActive({ ...request, kind: 'phone', intent: request.kind, serial: serial.current });
        return;
      }
      if (request.kind === 'call') {
        void source.current
          ?.dial(c, numbers[0])
          .catch((error) => toast({ title: 'Chưa mở được cuộc gọi', description: String(error), tone: 'error' }));
        setActive(null);
        return;
      }
    }
    setActive({ ...request, serial: serial.current });
    setZaloReturn(false);
  }, [request, account, toast]);
  useEffect(() => {
    const back = () => {
      if (waitingZalo.current) {
        waitingZalo.current = false;
        setZaloReturn(true);
      }
    };
    const visibility = () => {
      if (!document.hidden) back();
    };
    window.addEventListener('crm:resume', back);
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('crm:resume', back);
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);
  if (!account || !active) return null;
  const c = account.customers.getSnapshot().find((c) => c.id === active.customerId);
  if (!c || !mayOpen(c, active.kind, account.sync.local.userId)) return null;
  const close = () => {
    setActive(null);
    waitingZalo.current = false;
    clearQuickAction();
  };
  if (active.kind === 'phone')
    return (
      <Sheet open onOpenChange={(o) => !o && close()} title={`Chọn số · ${c.full_name}`}>
        <div className="flex flex-col gap-2">
          {contactPhones(c).map((number) => (
            <Button
              key={number}
              onClick={() => {
                setPhone(number);
                if (active.intent === 'call') {
                  void source.current
                    ?.dial(c, number)
                    .catch((e) => toast({ title: 'Chưa gọi được', description: String(e), tone: 'error' }));
                  close();
                } else setActive({ ...active, kind: 'zalo' });
              }}
            >
              {number}
            </Button>
          ))}
        </div>
      </Sheet>
    );
  return (
    <ActionSheet
      key={`${active.serial}:${active.kind}`}
      account={account}
      customer={c}
      kind={active.kind}
      draft={active.draft}
      phone={phone}
      onClose={close}
      zaloReturn={zaloReturn}
      onZaloOpen={() => {
        waitingZalo.current = true;
      }}
      onZaloSent={onZaloSent}
    />
  );
}

function ScheduleFields({
  schedule,
  onChange,
}: {
  schedule: ScheduleSuggestion;
  onChange: (s: ScheduleSuggestion) => void;
}) {
  const day = localDay(schedule.start),
    slot = slotFor(schedule.start);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(today);
    d.setDate(d.getDate() + i);
    return {
      value: localDay(d),
      label:
        i === 0
          ? 'Hôm nay'
          : i === 1
            ? 'Mai'
            : d.toLocaleDateString('vi-VN', { weekday: 'short', day: 'numeric', month: 'numeric' }),
    };
  });
  if (!days.some((d) => d.value === day)) days.push({ value: day, label: schedule.start.toLocaleDateString('vi-VN') });
  return (
    <FormGrid className={LONG_FIELD}>
      <div className={LONG_FIELD}>
        <SlotPicker
          days={days}
          day={day}
          slot={slot}
          suggested={slot}
          onDayChange={(d) => onChange(scheduleFor(d, slot, schedule.reason))}
          onSlotChange={(s: CallSlotKey) => onChange(scheduleFor(day, s, schedule.reason))}
        />
      </div>
      <label htmlFor="schedule-other-date" className={`${LONG_FIELD} flex flex-col gap-1 text-caption`}>
        Ngày khác
        <Input
          id="schedule-other-date"
          aria-label="Ngày hẹn khác"
          type="date"
          className={FIELD}
          value={day}
          min={localDay(today)}
          onChange={(e) => {
            if (e.target.value) onChange(scheduleFor(e.target.value, slot, schedule.reason));
          }}
        />
      </label>
    </FormGrid>
  );
}

function ActionSheet({
  account,
  customer: c,
  kind,
  draft: given,
  phone,
  onClose,
  zaloReturn,
  onZaloOpen,
  onZaloSent,
}: {
  account: RepositoryAccount;
  customer: Customer;
  kind: QuickAction;
  draft?: CallDraft;
  phone: string;
  onClose: () => void;
  zaloReturn: boolean;
  onZaloOpen: () => void;
  onZaloSent?: (c: Customer, text: string, id: string) => void;
}) {
  const toast = useToast();
  const [now] = useState(Date.now);
  const [draft] = useState<CallDraft>(() => given ?? { at: new Date(now).toISOString(), origin: 'manual' });
  const existing = draft.editAt ? callAttemptsOf(c).find((a) => a.at === draft.editAt) : null;
  const [result, setResult] = useState(() => initialCallResult(draft, (existing?.result as CallResult) ?? null));
  const [interestTier, setInterestTier] = useState<string | undefined>();
  const owner = c.owner_id === account.sync.local.userId && !c.archived_at;
  const showInterest = kind === 'outcome' && result === 'talked' && owner;
  const interestChanged =
    showInterest &&
    interestTier !== undefined &&
    interestTier !== customerInterestTier(c).key &&
    interestLevelForTier(c.interest_level, interestTier) !== Number(c.interest_level);
  const [note, setNote] = useState(existing?.note ?? '');
  const [interimNote, setInterimNote] = useState('');
  const noteRef = useRef(note);
  noteRef.current = note;
  const voiceInput = useRef<VoiceNoteInputHandle>(null);
  const [mode, setMode] = useState<NextMode>(() =>
    nextModeFor(callSuggestion(c, draft, result, now, account.customers.getSnapshot())),
  );
  const [schedule, setSchedule] = useState(() => initialSchedule(c, now));
  const [customTime, setCustomTime] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [templates, setTemplates] = useState(() => defaultTemplates(c, now));
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [text, setText] = useState(templates[0]?.text ?? '');
  const textEdited = useRef(false);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const [launched, setLaunched] = useState(false);
  const [editSchedule, setEditSchedule] = useState(kind === 'schedule');
  const editingRecorded = !!(existing?.result && draft.editAt);
  // Curtis 06/11: khách mới vừa "Nói chuyện được" → phân loại ngay trong hộp kết quả (Đạt / Loại / Để sau).
  const [classify, setClassify] = useState<'later' | 'qualify' | 'drop'>('later');
  const [dropReason, setDropReason] = useState<LeadDropReason | ''>('');
  const [dropNote, setDropNote] = useState('');
  const showClassify =
    kind === 'outcome' && !editingRecorded && result === 'talked' && canClassify(c, account.sync.local.userId);
  const classifyChoice = showClassify ? classify : 'later';
  const suggestion = editingRecorded ? null : callSuggestion(c, draft, result, now, account.customers.getSnapshot());
  const suggested =
    suggestion?.kind === 'schedule' ? suggestion : suggestion?.kind === 'drop' ? suggestion.fallback : null;
  useEffect(() => {
    if (kind === 'outcome' && result === 'talked') noteInput.current?.focus();
  }, [kind, result]);
  useEffect(() => {
    if (kind !== 'zalo') return;
    let alive = true;
    void account.remote
      .getZaloTemplatesRemote()
      .then((list) => {
        if (!alive || account.sync.local.isClosed || !Array.isArray(list) || textEdited.current) return;
        const valid = list.filter(
          (t): t is ZaloTemplate =>
            !!t && typeof t.id === 'string' && typeof t.name === 'string' && typeof t.text === 'string',
        );
        const next = defaultTemplates(c, now, valid);
        setTemplates(next);
        setTemplateId(next[0]?.id ?? '');
        setText(next[0]?.text ?? '');
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [account, c, kind, now]);
  const setOutcome = (value: CallResult) => {
    setResult(value);
    if (value !== 'talked') setInterestTier(undefined);
    setError('');
    const sug = callSuggestion(c, draft, value, now, account.customers.getSnapshot());
    setMode(nextModeFor(sug));
    setEditSchedule(false);
  };
  const appendTranscript = (transcript: string) => {
    const next = appendVoiceTranscript(noteRef.current, transcript);
    noteRef.current = next;
    setNote(next);
    setInterimNote('');
  };
  const setTranscriptInterim = (transcript: string) => {
    setInterimNote(transcript);
  };
  const noteValue = (value: string) => {
    noteRef.current = value;
    setNote(value);
    setInterimNote('');
  };
  const run = async (
    fn: () => Promise<unknown>,
    close = true,
    successTitle = 'Đã lưu trên máy',
    onUndo?: () => void,
  ) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
      if (account.sync.local.isClosed) return;
      if (close) {
        toast({
          title: successTitle,
          description: account.sync.isOnline() ? 'Đang đồng bộ.' : 'Ngoại tuyến · Chờ đồng bộ.',
          onUndo,
        });
        onClose();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Chưa lưu được. Thử lại.');
    } finally {
      setBusy(false);
    }
  };
  const save = () => {
    let beforeCall: Customer | undefined;
    let afterCall: Customer | undefined;
    return run(
      async () => {
        // Dừng nghe bên trong run: cờ busy bật trước nên bấm Lưu lần hai không tạo ghi chú trùng.
        await voiceInput.current?.stop();
        const savedNote = noteRef.current;
        if (kind === 'note') {
          if (!savedNote.trim()) throw new Error('Nhập ghi chú trước khi lưu.');
          return account.customers.addNote(c.id, savedNote);
        }
        if (kind === 'schedule') {
          if (+schedule.start <= Date.now()) throw new Error('Chọn lịch gọi trong tương lai.');
          return account.customers.update(c.id, schedulePatch(schedule));
        }
        if (!result) throw new Error('Chọn kết quả cuộc gọi.');
        if (classifyChoice === 'drop' && !dropReason) throw new Error('Chọn lý do loại khách.');
        if (classifyChoice === 'drop' && dropReason === 'khac' && !dropNote.trim())
          throw new Error('Lý do “Khác” cần mô tả thêm.');
        let custom = mode === 'custom' ? schedule : null;
        if (suggestion?.kind === 'ask' && mode !== 'none') {
          if (!customTime) throw new Error('Xác nhận đúng giờ khách hẹn.');
          const start = new Date(customTime);
          custom = {
            kind: 'schedule',
            start,
            end: new Date(start),
            reason: 'Khách hẹn gọi lại',
            label: start.toLocaleString('vi-VN'),
          };
        }
        if (interestChanged || (mode === 'drop' && suggestion?.kind === 'drop' && suggestion.auto))
          beforeCall = (await account.customers.get(c.id)) ?? undefined;
        const saved = await saveCall(
          account.customers,
          c.id,
          draft,
          result,
          savedNote,
          mode,
          custom,
          Date.now(),
          account.customers.getSnapshot(),
          showInterest ? interestTier : undefined,
        );
        afterCall = saved;
        // Phân loại sau khi cuộc gọi đã ghi: Đạt cần có cuộc "Nói chuyện được" (vừa ghi xong).
        if (classifyChoice === 'qualify') await qualifyLead(account.customers, c.id);
        if (classifyChoice === 'drop' && dropReason)
          await disqualifyLead(account.customers, c.id, dropReason, dropNote);
        return saved;
      },
      true,
      'Đã lưu trên máy',
      interestChanged
        ? () => {
            if (account.sync.local.isClosed || !beforeCall) return;
            // Hoàn nguyên mức quan tâm; giữ nhật ký cuộc gọi như Hoàn tác tự loại hiện có.
            void account.customers
              .update(c.id, withInterestRule(beforeCall, { interest_level: beforeCall.interest_level ?? null }))
              .catch(() => toast({ title: 'Chưa hoàn tác được. Thử lại.', tone: 'error' }));
          }
        : kind === 'outcome' && !editingRecorded && mode === 'drop' && suggestion?.kind === 'drop' && suggestion.auto
          ? () => {
              if (account.sync.local.isClosed) return;
              // Trả trạng thái, lịch và mức trước khi loại; giữ cuộc gọi vừa xác nhận.
              const before = beforeCall ?? c;
              void account.customers
                .update(
                  c.id,
                  withInterestRule(before, {
                    disqualified_at: before.disqualified_at ?? null,
                    disqualify_reason: before.disqualify_reason ?? null,
                    disqualify_note: before.disqualify_note ?? null,
                    next_call_at: before.next_call_at ?? null,
                    next_call_end: before.next_call_end ?? null,
                    next_call_reason: before.next_call_reason ?? null,
                    ...(afterCall?.interest_level !== before.interest_level
                      ? { interest_level: before.interest_level ?? null }
                      : {}),
                  }),
                )
                .catch(() => toast({ title: 'Chưa hoàn tác được. Thử lại.', tone: 'error' }));
            }
          : undefined,
    );
  };
  const openZalo = (automatic = false) =>
    run(async () => {
      const latestCustomer = account.customers.getSnapshot().find((item) => item.id === c.id) || c;
      if (latestCustomer.contact_prefs?.do_not_contact) throw new Error('Khách yêu cầu không liên hệ.');
      if (!text.trim() || !phone || account.sync.local.isClosed) return;
      try {
        await copyAndOpenZalo(text, phone);
      } catch (e) {
        if (automatic) throw new Error('Bấm Sao chép & mở Zalo để gửi');
        throw e;
      }
      setLaunched(true);
      onZaloOpen();
    }, false);
  const countdown = useZaloCountdown(
    kind === 'zalo' && !!text.trim() && !!phone && !c.contact_prefs?.do_not_contact,
    () => void openZalo(true),
  );
  const title =
    kind === 'outcome'
      ? editingRecorded
        ? 'Sửa kết quả cuộc gọi'
        : 'Kết quả cuộc gọi'
      : kind === 'note'
        ? 'Ghi chú nhanh'
        : kind === 'schedule'
          ? 'Hẹn gọi lại'
          : 'Nhắn Zalo';
  const dirty = !!note || !!interimNote || (kind === 'outcome' && !!result) || textEdited.current || editSchedule;
  return (
    <Sheet
      open
      contentProps={kind === 'zalo' ? countdown.contentProps : undefined}
      onOpenChange={(o) => !o && onClose()}
      title={`${title} · ${c.full_name}`}
      description={
        kind === 'outcome'
          ? draft.duration != null
            ? `Thời lượng máy: ${callDuration(draft.duration)}`
            : draft.estimateSec != null
              ? `Rời app khoảng ${callDuration(draft.estimateSec)} · ước lượng, gồm cả đổ chuông`
              : undefined
          : undefined
      }
      dirty={dirty && !busy}
      footer={
        kind === 'zalo' ? (
          <Button
            variant="primary"
            block
            loading={busy}
            disabled={!text.trim() || !phone}
            onClick={() => {
              countdown.cancel();
              void openZalo();
            }}
          >
            Sao chép & mở Zalo{countdown.remaining !== null ? ` · ${countdown.remaining}` : ''}
          </Button>
        ) : (
          <Button variant="primary" block loading={busy} onClick={save}>
            {editingRecorded ? 'Lưu thay đổi' : 'Lưu'}
          </Button>
        )
      }
    >
      {/* Ngăn kéo thao tác nhanh giữ một lớp (ít chạm, UX §3): không bọc thêm khu + thẻ; mục con vẫn thụt lề. */}
      <div className="flex flex-col gap-4">
        {kind === 'outcome' && (
          <>
            <OutcomePicker value={result} onValueChange={setOutcome} />
            {showInterest && (
              <InterestTierPicker
                value={interestTier ?? customerInterestTier(c).key}
                disabled={busy}
                onChange={setInterestTier}
              />
            )}
            <div className="flex flex-col gap-1 text-caption">
              <label htmlFor="call-note">Ghi chú cuộc gọi</label>
              <div className="grid">
                <Textarea
                  id="call-note"
                  ref={noteInput}
                  className="col-start-1 row-start-1 w-full pr-14 pb-14"
                  // Đang nghe thì khoá gõ: chữ tạm nằm trong ô, gõ vào sẽ chốt nó rồi bị nối lặp khi chữ chốt về.
                  readOnly={!!interimNote}
                  aria-label="Ghi chú cuộc gọi"
                  rows={3}
                  value={voiceNotePreview(note, interimNote)}
                  onChange={(e) => noteValue(e.target.value)}
                />
                <VoiceNoteInput
                  ref={voiceInput}
                  account={account}
                  disabled={busy}
                  onTranscript={appendTranscript}
                  onInterim={setTranscriptInterim}
                />
              </div>
            </div>
            {result && note.trim() && <AiNoteReview account={account} customer={c} note={note} />}
            {result && (
              <FormSubsection title="Bước tiếp theo" className={`${LONG_FIELD} [&>div>*]:basis-full`}>
                {suggested && mode === 'suggested' && (
                  <p className="text-caption text-ink-muted">
                    {suggested.label} · {suggested.reason}
                  </p>
                )}
                {suggestion?.kind === 'drop' && (
                  <>
                    <p className="text-caption">{suggestion.text}</p>
                    {!suggestion.auto && (
                      <label className="flex min-h-11 items-center gap-2 text-caption">
                        <input
                          type="checkbox"
                          checked={mode === 'drop'}
                          onChange={(e) => setMode(e.target.checked ? 'drop' : 'none')}
                        />
                        Loại khách: Số sai
                      </label>
                    )}
                  </>
                )}
                {suggestion?.kind === 'ask' && mode !== 'none' ? (
                  <label className="flex flex-col gap-1 text-caption">
                    Đúng giờ khách hẹn
                    <input
                      className={FIELD}
                      aria-label="Giờ khách hẹn"
                      type="datetime-local"
                      value={customTime}
                      onChange={(e) => setCustomTime(e.target.value)}
                    />
                  </label>
                ) : (
                  <>
                    {editSchedule && (
                      <ScheduleFields
                        schedule={schedule}
                        onChange={(s) => {
                          setSchedule(s);
                          setMode('custom');
                        }}
                      />
                    )}
                    <Button
                      onClick={() => {
                        setMode('custom');
                        setEditSchedule(true);
                      }}
                    >
                      Đổi lịch gọi
                    </Button>
                  </>
                )}
                <label className="flex min-h-11 items-center gap-2 text-caption">
                  <input
                    type="checkbox"
                    checked={mode === 'none'}
                    onChange={(e) =>
                      setMode(
                        e.target.checked
                          ? 'none'
                          : suggestion?.kind === 'ask'
                            ? 'custom'
                            : suggestion?.kind === 'drop' && suggestion.auto
                              ? 'drop'
                              : 'suggested',
                      )
                    }
                  />
                  Không hẹn gọi tiếp
                </label>
              </FormSubsection>
            )}
            {showClassify && (
              <fieldset className={`${LONG_FIELD} flex flex-col gap-2 pl-3 sm:pl-4`}>
                <legend className="text-body-strong">Phân loại khách</legend>
                {(
                  [
                    ['later', 'Để sau'],
                    ['qualify', 'Đạt → Tiềm năng'],
                    ['drop', 'Loại'],
                  ] as const
                ).map(([value, label]) => (
                  <label key={value} className="flex min-h-11 items-center gap-2 text-body">
                    <input
                      type="radio"
                      name="call-classify"
                      value={value}
                      checked={classify === value}
                      onChange={() => setClassify(value)}
                    />
                    {label}
                  </label>
                ))}
                {classify === 'drop' && (
                  <DropReasonFields
                    reason={dropReason}
                    note={dropNote}
                    onReason={setDropReason}
                    onNote={setDropNote}
                    disabled={busy}
                  />
                )}
              </fieldset>
            )}
          </>
        )}
        {kind === 'note' && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-1 text-caption">
              <label htmlFor="quick-note">Nội dung</label>
              <div className="grid">
                <Textarea
                  id="quick-note"
                  className="col-start-1 row-start-1 w-full pr-14 pb-14"
                  // Đang nghe thì khoá gõ: chữ tạm nằm trong ô, gõ vào sẽ chốt nó rồi bị nối lặp khi chữ chốt về.
                  readOnly={!!interimNote}
                  aria-label="Nội dung ghi chú"
                  rows={5}
                  value={voiceNotePreview(note, interimNote)}
                  onChange={(e) => noteValue(e.target.value)}
                />
                <VoiceNoteInput
                  ref={voiceInput}
                  account={account}
                  disabled={busy}
                  onTranscript={appendTranscript}
                  onInterim={setTranscriptInterim}
                />
              </div>
            </div>
            {note.trim() && <AiNoteReview account={account} customer={c} note={note} />}
          </div>
        )}
        {kind === 'schedule' && <ScheduleFields schedule={schedule} onChange={setSchedule} />}
        {kind === 'zalo' && (
          <>
            <label htmlFor="zalo-template-select" className="flex flex-col gap-1 text-caption">
              Mẫu tin
              <select
                id="zalo-template-select"
                aria-label="Mẫu tin"
                className={FIELD}
                value={templateId}
                onChange={(e) => {
                  setTemplateId(e.target.value);
                  setText(templates.find((t) => t.id === e.target.value)?.text ?? '');
                  textEdited.current = true;
                }}
              >
                {templates.map((t, i) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {i === 0 ? ' · Gợi ý' : ''}
                  </option>
                ))}
              </select>
            </label>
            <AiZaloDraft
              account={account}
              customer={c}
              onDraft={(draftText) => {
                setText(draftText);
                textEdited.current = true;
              }}
            />
            <Textarea
              className="w-full"
              id="zalo-message-text"
              aria-label="Nội dung tin nhắn"
              rows={7}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                textEdited.current = true;
              }}
            />
            <Button
              variant="secondary"
              onClick={() => {
                onClose();
                window.history.pushState(null, '', `/tai-lieu?customer=${encodeURIComponent(c.id)}`);
                window.dispatchEvent(new PopStateEvent('popstate'));
              }}
            >
              Gửi tài liệu
            </Button>
            {launched && zaloReturn && (
              <section className="flex flex-col gap-2" aria-label="Xác nhận Zalo">
                <p className="text-body-strong">Đã gửi tin trong Zalo?</p>
                <div className="flex gap-2">
                  <Button
                    loading={busy}
                    onClick={() =>
                      void run(
                        async () => {
                          await account.customers.update(
                            c.id,
                            appendInteractionPatch(
                              c,
                              createInteraction(
                                'sent',
                                account.sync.local.userId,
                                new Date().toISOString(),
                                templateId,
                              ),
                            ),
                          );
                          onZaloSent?.(c, text, templateId);
                        },
                        true,
                        'Đã ghi tương tác Zalo',
                      )
                    }
                  >
                    Đã gửi
                  </Button>
                  <Button onClick={onClose}>Chưa gửi</Button>
                </div>
              </section>
            )}
          </>
        )}
        {kind !== 'zalo' && <InteractionRecorder account={account} customer={c} showCallAction={kind !== 'outcome'} />}
        {error && (
          <p role="alert" className="text-caption text-alert-text">
            {error}
          </p>
        )}
        {kind !== 'zalo' && !account.sync.isOnline() && (
          <p className="text-caption text-ink-muted">Ngoại tuyến · Thay đổi được lưu trên máy.</p>
        )}
      </div>
    </Sheet>
  );
}
