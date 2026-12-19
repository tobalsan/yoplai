import { Show } from "solid-js";
import type { ChannelSurface } from "@mage/shared/types";
import discord from "../../assets/surfaces/discord.svg";
import mattermost from "../../assets/surfaces/mattermost.svg";
import slack from "../../assets/surfaces/slack.svg";
import { Icon } from "../ui/Icon";

const channelSurfaces = {
  discord: { name: "Discord", logo: discord },
  mattermost: { name: "Mattermost", logo: mattermost },
  slack: { name: "Slack", logo: slack },
} satisfies Record<ChannelSurface, { name: string; logo: string }>;

export function channelSurface(surface?: string) {
  return surface && Object.hasOwn(channelSurfaces, surface) ? channelSurfaces[surface as ChannelSurface] : undefined;
}

export function SurfaceLogo(props: { surface?: string }) {
  const brand = () => channelSurface(props.surface);
  return <Show when={brand()} fallback={<Icon name="message-circle" size={12} aria-hidden="true" />}>
    {(channel) => <img width="12" height="12" src={channel().logo} alt={channel().name} />}
  </Show>;
}
