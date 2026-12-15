// Desktop notifications from WSL via PowerShell toast notifications
// Falls back silently if PowerShell is unavailable

import { execFileSync } from "child_process";

export function sanitizePsText(value: string, maxLength?: number): string {
  const cleaned = value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/\r?\n/g, " ");
  const bounded = maxLength !== undefined ? cleaned.slice(0, maxLength) : cleaned;
  return bounded.replace(/'/g, "''");
}

export function buildToastScript(title: string, body: string): string {
  const safeTitle = sanitizePsText(title, 120);
  const safeBody = sanitizePsText(body, 200);
  return `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $textNodes = $template.GetElementsByTagName('text'); $textNodes.Item(0).AppendChild($template.CreateTextNode('${safeTitle}')) > $null; $textNodes.Item(1).AppendChild($template.CreateTextNode('${safeBody}')) > $null; $toast = [Windows.UI.Notifications.ToastNotification]::new($template); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Molt.tui').Show($toast)`;
}

export function buildClipboardScript(text: string): string {
  const safe = text.replace(/\x00/g, "").replace(/'/g, "''");
  return `Set-Clipboard -Value '${safe}'`;
}

export function notify(title: string, body: string) {
  try {
    const script = buildToastScript(title, body);
    execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
      encoding: "utf-8",
      timeout: 5000,
    });
  } catch {
    // Silent fallback: notification is nice-to-have, not critical
  }
}

export function copyToClipboard(text: string): boolean {
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-Command", buildClipboardScript(text)], {
      encoding: "utf-8",
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}
