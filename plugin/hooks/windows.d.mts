export interface WindowsProcess {
  ppid: number;
  started: string;
  args: string;
}
export const WINDOWS: boolean;
/** The one process id that stands for every Codex window on Windows. */
export const CODEX_ON_WINDOWS: number;
export function plainCommand(line: string): string;
export function parseProcesses(text: string): Map<number, WindowsProcess>;
export function processes(maxAge?: number, pid?: number): Map<number, WindowsProcess>;
export function processesSoon(): Promise<Map<number, WindowsProcess>>;
export function parentsIn(all: Map<number, WindowsProcess>, pid: number): number[];
