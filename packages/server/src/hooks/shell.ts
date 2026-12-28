/** How a command hook string is turned into a program and its arguments. */
export type Shell = (command: string) => { file: string; args: string[] };

export const posixShell: Shell = (command) => ({ file: "sh", args: ["-c", command] });
