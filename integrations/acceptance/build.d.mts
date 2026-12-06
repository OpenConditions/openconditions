export interface PackageNotice {
  name: string;
  version: string;
  license: string;
  texts: string[];
}

export function collectNotices(inputs: readonly string[], workingDir: string): PackageNotice[];
export function noticeBanner(notices: readonly PackageNotice[]): string;
export function acceptanceBanner(): Promise<string>;
