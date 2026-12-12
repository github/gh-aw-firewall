import type { Readable } from 'stream';
import { requireObject } from '../json-validation';
import type { NvxOneShotExecutionResult } from './one-shot-adapter';

export interface NvxReadyIdentity {
  readonly pid: number;
  readonly startTime: number;
}

export interface NvxTerminalStatus {
  readonly exitCode: number;
  readonly category: NvxOneShotExecutionResult['category'];
}

function terminalStatus(record: Record<string, unknown>): NvxTerminalStatus {
  if (record.event === 'interrupted') return { exitCode: 130, category: 'cancelled' };
  if (record.event === 'failed' && typeof record.code === 'string' &&
      typeof record.message === 'string') {
    throw new Error(`NVX failed [${record.code}]: ${record.message}`);
  }
  const exitCode = record.status_code;
  if (record.event !== 'exited' || typeof exitCode !== 'number' ||
      !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255 ||
      (exitCode === 0 && record.category !== 'exit')) {
    throw new Error('Invalid NVX terminal status');
  }
  switch (record.category) {
    case 'exit':
    case 'failed':
    case 'out-of-memory':
      return { exitCode, category: exitCode === 0 ? 'success' : 'guest-exit' };
    case 'timeout':
    case 'signal':
      return { exitCode, category: record.category };
    default:
      throw new Error('Invalid NVX exit category');
  }
}

export function readSupervisedStatus(stream: Readable) {
  let resolveReady!: (identity: NvxReadyIdentity) => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<NvxReadyIdentity>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let ended = false;
  const completed = (async () => {
    let pending = Buffer.alloc(0);
    let seenReady = false;
    let terminal: NvxTerminalStatus | undefined;
    for await (const chunk of stream) {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      let newline: number;
      while ((newline = pending.indexOf(10)) !== -1) {
        if (newline >= 4096 || terminal) throw new Error('Unexpected NVX status record');
        const record = requireObject(JSON.parse(pending.toString('utf8', 0, newline)), 'NVX status');
        pending = pending.subarray(newline + 1);
        if (record.event === 'ready' && !seenReady) {
          const { pid, start_time: startTime } = requireObject(record.openvmm, 'NVX OpenVMM');
          if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 ||
              typeof startTime !== 'number' || !Number.isSafeInteger(startTime) || startTime < 0) {
            throw new Error('Invalid NVX OpenVMM identity');
          }
          seenReady = true;
          resolveReady({ pid, startTime });
        } else {
          ended = true;
          terminal = terminalStatus(record);
          if (!seenReady) throw new Error('NVX ended before readiness');
        }
      }
      if (pending.length >= 4096) throw new Error('Oversized NVX status record');
    }
    if (!terminal || pending.length) throw new Error('Missing or incomplete NVX terminal record');
    return terminal;
  })();
  void completed.catch((error) => {
    ended = true;
    rejectReady(error);
  });
  void ready.catch(() => undefined);
  return { ready, completed, ended: () => ended };
}
