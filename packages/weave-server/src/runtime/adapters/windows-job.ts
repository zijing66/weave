import { koffi } from './koffi-loader.js';

/**
 * Windows Job Object 薄封装（launch sandbox 的 Windows 后端，2026-12-10 计划 §9
 * 本机实测定案）：内存硬限（PROCESS_MEMORY）+ CPU HARD_CAP + 优先级降级 +
 * KILL_ON_JOB_CLOSE（进程树收口）。koffi FFI 零编译；模块只在 Runtime Host
 * 进程加载（daemon 零接触——windows-pty 同款纪律）。
 *
 * 实测定案写死在这里：HARD_CAP flag = 0x4（0x2 是 WEIGHT_BASED 恒 err 87）；
 * CpuRate 单位 = 万分之一、语义 = 占全机总容量（rate 300 = 3% 全机）；软限
 * （SOFT 系 flag）空闲不节流，strict 必须 HARD_CAP；Query 组合有 segfault
 * 案例，这里只写不读。
 */

export interface JobLimits {
  /** 内存硬限（字节，per process）；0 = 不限。 */
  memoryBytes?: number;
  /** CPU HARD_CAP，占全机总容量的万分之几（300 = 3% 全机）；0 = 不限。 */
  cpuRate?: number;
  /** light 档的优先级降级（BELOW_NORMAL）；strict 恒带。 */
  belowNormalPriority?: boolean;
}

const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x100;
const JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x20;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const BELOW_NORMAL_PRIORITY_CLASS = 0x4000;

/** CPU 速率控制是独立的 info class（JOBOBJECT_CPU_RATE_CONTROL_INFORMATION）：
 *  ControlFlags 0x1=ENABLE、0x2=SOFT（权重量表）、0x4=HARD_CAP；CpuRate 万分比、
 *  语义 = 占全机总容量。SetInformationJobObject 调两次（extended + cpu rate）。 */
const JOB_OBJECT_CPU_RATE_CONTROL = 15;
const CPU_RATE_ENABLE = 0x1;
const CPU_RATE_HARD_CAP = 0x4;

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;

let kernel32: ReturnType<typeof import('koffi').load> | null = null;
type KoffiStruct = NonNullable<ReturnType<NonNullable<typeof import('koffi')['struct']>>>;
let Basic: KoffiStruct | null = null;
let Ext: KoffiStruct | null = null;
let CpuRate: KoffiStruct | null = null;
let CpuRatePointer: ReturnType<typeof import('koffi').pointer> | null = null;
let fns: {
  CreateJobObjectW: (a: null, name: null) => unknown;
  SetInformationJobObject: (job: unknown, classId: number, info: unknown, size: number) => boolean;
  SetCpuRate: (job: unknown, classId: number, info: unknown, size: number) => boolean;
  AssignProcessToJobObject: (job: unknown, proc: unknown) => boolean;
  TerminateJobObject: (job: unknown, code: number) => boolean;
  CloseHandle: (h: unknown) => boolean;
  OpenProcess: (access: number, inherit: boolean, pid: number) => unknown;
} | null = null;

function load(): NonNullable<typeof fns> {
  if (fns) return fns;
  const k = koffi();
  // koffi 的类型名注册在模块级全局（进程内持久）：重复 load（探测 + 真用）会撞
  // Duplicate type name——先查再注册，已存在就复用。
  const struct = (name: string, members: Record<string, string>): ReturnType<typeof k.struct> => {
    try {
      return k.type(name) as ReturnType<typeof k.struct>;
    } catch {
      return k.struct(name, members);
    }
  };
  kernel32 = k.load('kernel32.dll');
  const VoidP = k.pointer('void');
  Basic = struct('JOBOBJECT_BASIC_LIMIT_INFORMATION', {
    PerProcessUserTimeLimit: 'int64',
    PerJobUserTimeLimit: 'int64',
    LimitFlags: 'uint32',
    MinimumWorkingSetSize: 'size_t',
    MaximumWorkingSetSize: 'size_t',
    ActiveProcessLimit: 'uint32',
    Affinity: 'uintptr_t',
    PriorityClass: 'uint32',
    SchedulingClass: 'uint32',
  });
  struct('IO_COUNTERS', {
    ReadOperationCount: 'uint64',
    WriteOperationCount: 'uint64',
    OtherOperationCount: 'uint64',
    ReadTransferCount: 'uint64',
    WriteTransferCount: 'uint64',
    OtherTransferCount: 'uint64',
  });
  CpuRate = struct('JOBOBJECT_CPU_RATE_CONTROL_INFORMATION', {
    ControlFlags: 'uint32',
    CpuRate: 'uint32',
  });
  CpuRatePointer = k.pointer(CpuRate!);
  Ext = struct('JOBOBJECT_EXTENDED_LIMIT_INFORMATION', {
    BasicLimitInformation: Basic! as unknown as string,
    IoInfo: 'IO_COUNTERS',
    ProcessMemoryLimit: 'size_t',
    JobMemoryLimit: 'size_t',
    PeakProcessMemoryUsed: 'size_t',
    PeakJobMemoryUsed: 'size_t',
  });
  fns = {
    CreateJobObjectW: kernel32.func('__stdcall', 'CreateJobObjectW', VoidP, [VoidP, 'str16']),
    SetInformationJobObject: kernel32.func('__stdcall', 'SetInformationJobObject', 'bool', [VoidP, 'int', Ext, 'uint32']),
    // CpuRate 的 8 字节小结构走指针形（值编组实测恒 false，指针形稳定）
    SetCpuRate: kernel32.func('__stdcall', 'SetInformationJobObject', 'bool', [VoidP, 'int', CpuRatePointer, 'uint32']),
    AssignProcessToJobObject: kernel32.func('__stdcall', 'AssignProcessToJobObject', 'bool', [VoidP, VoidP]),
    TerminateJobObject: kernel32.func('__stdcall', 'TerminateJobObject', 'bool', [VoidP, 'uint32']),
    CloseHandle: kernel32.func('__stdcall', 'CloseHandle', 'bool', [VoidP]),
    OpenProcess: kernel32.func('__stdcall', 'OpenProcess', VoidP, ['uint32', 'bool', 'uint32']),
  };
  return fns;
}

/** Ext 结构体的字节宽度（SetInformationJobObject 的 cbSize）。 */
function koffiSize(): number {
  const k = koffi();
  return k.sizeof(Ext!);
}

/** CpuRateControl 结构体的字节宽度。 */
function cpuRateSize(): number {
  const k = koffi();
  return k.sizeof(CpuRate!);
}

/** 一个已配置的 Job：assign 后进程树吃全部限制；close 即整树终止（KILL_ON_JOB_CLOSE）。 */
export interface JobHandle {
  assign(pid: number): boolean;
  terminate(exitCode?: number): boolean;
  close(): void;
}

export function createJob(limits: JobLimits): JobHandle {
  const f = load();
  const job = f.CreateJobObjectW(null, null);
  if (job == null) throw new Error('CreateJobObjectW failed');
  let flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (limits.memoryBytes && limits.memoryBytes > 0) flags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY;
  if (limits.belowNormalPriority) flags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS;
  const info = {
    BasicLimitInformation: {
      PerProcessUserTimeLimit: 0,
      PerJobUserTimeLimit: 0,
      LimitFlags: flags,
      MinimumWorkingSetSize: 0,
      MaximumWorkingSetSize: 0,
      ActiveProcessLimit: 0,
      Affinity: 0,
      PriorityClass: limits.belowNormalPriority ? BELOW_NORMAL_PRIORITY_CLASS : 0,
      SchedulingClass: 5,
    },
    IoInfo: {
      ReadOperationCount: 0,
      WriteOperationCount: 0,
      OtherOperationCount: 0,
      ReadTransferCount: 0,
      WriteTransferCount: 0,
      OtherTransferCount: 0,
    },
    ProcessMemoryLimit: limits.memoryBytes ?? 0,
    JobMemoryLimit: 0,
    PeakProcessMemoryUsed: 0,
    PeakJobMemoryUsed: 0,
  };
  if (!f.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, koffiSize())) {
    f.CloseHandle(job);
    throw new Error('SetInformationJobObject failed');
  }
  if (limits.cpuRate && limits.cpuRate > 0) {
    // koffi 3.5 的 8 字节小结构值编组不稳（实测恒 false），指针形稳定：
    const cpu = koffi().as(
      { ControlFlags: CPU_RATE_ENABLE | CPU_RATE_HARD_CAP, CpuRate: limits.cpuRate },
      CpuRatePointer!,
    );
    if (!f.SetCpuRate(job, JOB_OBJECT_CPU_RATE_CONTROL, cpu, cpuRateSize())) {
      f.CloseHandle(job);
      throw new Error('SetInformationJobObject(CpuRateControl) failed');
    }
  }
  const PROCESS_SET_QUOTA = 0x0100;
  const PROCESS_TERMINATE = 0x0001;
  return {
    assign(pid: number): boolean {
      const h = f.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid);
      if (h == null) return false;
      try {
        return f.AssignProcessToJobObject(job, h);
      } finally {
        f.CloseHandle(h);
      }
    },
    terminate(exitCode = 1): boolean {
      return f.TerminateJobObject(job, exitCode);
    },
    close(): void {
      // KILL_ON_JOB_CLOSE：close 即整树终止——launch 实例停进程走这条（比 pty.kill
      // 干净：pty 只关 stdin，进程树收口靠 Job）。
      f.CloseHandle(job);
    },
  };
}

/** koffi 可载即能力在（Host 进程内探测一次）；daemon 侧不引本模块。 */
export function koffiAvailable(): boolean {
  try {
    load();
    return true;
  } catch {
    return false;
  }
}
