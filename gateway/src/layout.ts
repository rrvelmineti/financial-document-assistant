/**
 * The navigation bar shared by the gateway's HTML pages (/, /try, /dashboard, /prove), so a visitor can move between
 * them from anywhere. Each page keeps its own palette; the bar uses the CSS variables every page defines
 * (--fg, --line, --link).
 */
import { esc } from "./dashboard.js";

export type Page = "home" | "try" | "dashboard" | "prove";

export const NAV_CSS =
  "nav.site { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 18px; padding: 4px 0 12px; margin: 0 0 12px; " +
  "border-bottom: 1px solid var(--line); font-size: .95rem; }\n" +
  "nav.site a { text-decoration: none; color: var(--link); padding: 6px 0; }\n" +
  "nav.site a.brand { color: var(--fg); font-weight: 700; margin-right: auto; }\n" +
  'nav.site a[aria-current="page"] { color: var(--fg); font-weight: 600; border-bottom: 2px solid var(--link); }\n';

export function siteNav(publicUrl: string, current: Page): string {
  const u = publicUrl.replace(/\/$/, "");
  const item = (page: Page | null, href: string, label: string) =>
    `<a href="${esc(href)}"${page === current ? ' aria-current="page"' : ""}>${label}</a>`;
  return (
    `<nav class="site" aria-label="VerifiedAnswers">` +
    `<a class="brand" href="${esc(`${u}/`)}">VerifiedAnswers</a>` +
    item("home", `${u}/`, "Home") +
    item("try", `${u}/try`, "Try it") +
    item("dashboard", `${u}/dashboard`, "Dashboard") +
    item("prove", `${u}/prove`, "Prove") +
    item(null, `${u}/.well-known/agent-card.json`, "Agent Card") +
    `</nav>`
  );
}
