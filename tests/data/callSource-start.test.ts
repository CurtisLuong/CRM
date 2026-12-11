import type { SupabaseClient } from '@supabase/supabase-js';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CallSource, type DeviceCall, installCallSource } from '@/data/callSource';
import { LocalDB } from '@/data/localdb';
import { CustomerRepository } from '@/data/repositories/customers';
import type { RepositoryAccount } from '@/data/repositories/session';
import { CustomerSync } from '@/data/sync';

// Mở app từ đầu (Android đã tắt app): phải nhận cuộc tự bấm số / khách gọi đến mà không cần rời-quay lại.
type TestHost = Window & { Capacitor?: unknown };
const host = window as TestHost;
const NOW = Date.parse('2026-12-11T03:00:00Z');
let local: LocalDB;
let account: RepositoryAccount;
let source: CallSource | undefined;
async function settle() {
  for (let n = 0; n < 12; n++) await new Promise((resolve) => setImmediate(resolve));
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  local = await LocalDB.open('u', new IDBFactory());
  const sync = new CustomerSync(local, {} as SupabaseClient, () => false);
  account = { customers: new CustomerRepository(sync), sync } as RepositoryAccount;
  await local.put({ id: 'c', owner_id: 'u', phone: '0901234567', full_name: 'Trường' });
});
afterEach(() => {
  source?.dispose();
  local.close();
  delete host.Capacitor;
  vi.useRealTimers();
});
describe('quét nhật ký cuộc gọi khi mở app', () => {
  it('nhận cuộc gọi đến và cuộc tự bấm số ngay khi mở, không cần quay lại app', async () => {
    const calls: DeviceCall[] = [
      { id: 'in1', number: '+84901234567', startedAt: NOW - 60_000, durationSec: 30, direction: 'in' },
      { id: 'out1', number: '0901 234 567', startedAt: NOW - 30_000, durationSec: 45, direction: 'out' },
    ];
    const fetchSince = vi.fn().mockResolvedValue({ calls });
    host.Capacitor = { isNativePlatform: () => true, Plugins: { CallLog: { fetchSince } } };
    const pending = vi.fn();
    source = installCallSource(account, pending, { syncOnStart: true });
    await settle();
    expect(fetchSince).toHaveBeenCalledTimes(1);
    const saved = await account.customers.get('c');
    expect(saved?.call_attempts?.map((a) => a?.direction)).toEqual(['in', 'out']);
    await vi.waitFor(() =>
      expect(pending).toHaveBeenCalledWith('c', expect.objectContaining({ device_id: 'out1', result: null })),
    );
  });
  it('không quét khi chưa bật, và không làm gì trên web (không có vỏ Android)', async () => {
    const fetchSince = vi.fn().mockResolvedValue({ calls: [] });
    host.Capacitor = { isNativePlatform: () => true, Plugins: { CallLog: { fetchSince } } };
    source = installCallSource(account, vi.fn());
    await settle();
    expect(fetchSince).not.toHaveBeenCalled();
    source.dispose();
    delete host.Capacitor;
    const pending = vi.fn();
    source = installCallSource(account, pending, { syncOnStart: true });
    await settle();
    expect(pending).not.toHaveBeenCalled();
  });
});
