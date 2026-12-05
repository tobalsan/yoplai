export type SectionId =
  | "chats" | "agents" | "board" | "orchestrator"
  | "skills" | "dashboards" | "admin" | "account";

export type Section = { id: SectionId; title: string };

const titles: Record<SectionId, string> = {
  chats: "Chats",
  agents: "Agents",
  board: "Board",
  orchestrator: "Orchestrator",
  skills: "Skills",
  dashboards: "Dashboards",
  admin: "Admin",
  account: "Account settings",
};

const homes: Record<SectionId, string> = {
  chats: "/",
  agents: "/agents",
  board: "/projects",
  orchestrator: "/orchestrator",
  skills: "/skills",
  dashboards: "/dashboards",
  admin: "/admin",
  account: "/account/settings",
};

/** The default destination when entering a section. */
export function sectionHome(section: SectionId): string {
  return homes[section];
}

// First path segment (after the base path) to section. Anything not listed belongs to Chats,
// so rooms, projects, shared chats, Archive, Teams and extension routes keep the agent list.
const owners: Record<string, SectionId> = {
  agents: "agents",
  projects: "board",
  orchestrator: "orchestrator",
  skills: "skills",
  dashboards: "dashboards",
  "remote-dashboards": "dashboards",
  admin: "admin",
  account: "account",
  "remote-gateways": "account",
};

/** The section a path (without base) belongs to. Single source for the rail, sidebar host, gear and top bar. */
export function sectionForPath(pathname: string): Section {
  const segment = pathname.split("/")[1] ?? "";
  const id = Object.hasOwn(owners, segment) ? owners[segment] : "chats";
  const title = /^\/account\/local-clis\/?$/.test(pathname) ? "Local CLIs" : titles[id];
  return { id, title };
}
