const NAME = "accounting-prototype.backup";

const escapeXml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const string = (text: string) => `<string>${escapeXml(text)}</string>`;

/** A launchd job for macOS that saves and checks a backup every day, and shows a notification when that fails. */
export function schedulePlist({ project, node, path }: { project: string; node: string; path: string }): string {
  // The shell gets the path of Node as $0, so it needs no quoting.
  const cli = `"$0" --env-file-if-exists=.env src/backup/cli.ts`;
  const alert = `osascript -e 'display notification "ดู Library/Logs/${NAME}.log" with title "สำรองข้อมูลบัญชีไม่สำเร็จ"'`;
  const script = `exec >> "$HOME/Library/Logs/${NAME}.log" 2>&1; date; ${cli} create && ${cli} check || ${alert}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(NAME)}
  <key>ProgramArguments</key>
  <array>${["/bin/sh", "-c", script, node].map(string).join("")}</array>
  <key>WorkingDirectory</key>${string(project)}
  <key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}</dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>20</integer><key>Minute</key><integer>0</integer></dict>
</dict>
</plist>`;
}
