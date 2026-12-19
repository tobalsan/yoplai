import type { Accessor, Component } from "solid-js";
import type { Location } from "@solidjs/router";
import type { SectionId } from "../lib/sections";
import { AgentSidebar } from "./AgentSidebar";
import { ArtifactsSidebar } from "./ArtifactsSidebar";
import { DashboardsSidebar } from "./DashboardsSidebar";
import { SettingsSidebar } from "./SettingsSidebar";
import { SkillsSidebar } from "./SkillsSidebar";

export type SectionSidebarProps = {
  /** True while the sidebar is hidden (collapsed and not peeking). */
  collapsed: Accessor<boolean>;
  /** False when this sidebar is peeking over another section's page. */
  isCurrentSection: boolean;
  pendingLocation?: Accessor<Pick<Location, "pathname" | "search"> | undefined>;
  /** Call after the user picks an item, so the shell can close a drawer or peek. */
  onSelect?: () => void;
};

/**
 * The sidebar each section shows next to the rail. A section without an entry has none and its page
 * uses the full width. A later slice adds its sidebar here and touches nothing else.
 */
export const sectionSidebars: Partial<Record<SectionId, Component<SectionSidebarProps>>> = {
  chats: AgentSidebar,
  skills: SkillsSidebar,
  dashboards: DashboardsSidebar,
  artifacts: ArtifactsSidebar,
  settings: SettingsSidebar,
};
