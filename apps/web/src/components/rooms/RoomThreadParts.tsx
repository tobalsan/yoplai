import { Icon } from "../ui/Icon";
import { Button } from "../ui/Button";
import { For, Show, type JSX } from "solid-js";
import type { RoomPerson, RoomThread } from "../../api/rooms";
import type { RoomAgentProfile } from "../../lib/room-agents";
import { namesSentence } from "../../lib/names-sentence";
import { formatFeedDay } from "../chat/FeedTranscript";
import { ThreadWorking } from "../chat/ThreadWorking";
import { RoomAgentAvatar, RoomFaces, RoomPersonAvatar } from "./RoomAgentAvatar";
import "./RoomThreadParts.css";

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function replyTime(timestamp: number) {
  const day = formatFeedDay(timestamp, Date.now(), { recentWeekdays: true });
  return day === "Today" ? clock.format(timestamp) : day;
}

/** The face of a person or agent named in a thread, from what the room already knows about them. */
function Face(props: { kind: "user" | "agent"; id?: string; name: string; size: number; agents: RoomAgentProfile[]; people: RoomPerson[] }) {
  const agent = () => props.kind === "agent" ? props.agents.find((item) => item.id === props.id) ?? props.agents.find((item) => item.name === props.name) : undefined;
  return <Show when={agent()} fallback={<RoomPersonAvatar name={props.name} local={props.id === "local"} size={props.size}
    image={props.people.find((person) => person.id === props.id || person.name === props.name)?.image} />}>
    {(known) => <RoomAgentAvatar agent={known()} size={props.size} />}
  </Show>;
}

/** Under the message a thread started from: faces, reply count, and who is working or when the last reply came. */
export function RoomThreadLink(props: { thread: RoomThread; agents: RoomAgentProfile[]; people: RoomPerson[]; onOpen: () => void }): JSX.Element {
  const replies = () => props.thread.replyCount;
  const working = () => props.thread.working && !props.thread.closed;
  const names = () => props.thread.workingAgents.map(({ name }) => name);
  const last = () => props.thread.lastReplyAt === undefined ? "" : " " + replyTime(props.thread.lastReplyAt);
  return <button type="button" class="room-thread-link" onClick={props.onOpen}
    aria-label={`${replies()} ${replies() === 1 ? "reply" : "replies"} in thread${props.thread.closed ? ", closed. Reopen" : ". Open thread"}`}>
    <RoomFaces class="room-thread-link-faces"><For each={props.thread.participants.slice(0, 3)}>{(who) =>
      <Face kind={who.kind} id={who.id} name={who.name} size={20} agents={props.agents} people={props.people} />}</For></RoomFaces>
    <span class="room-thread-link-count">{replies()} {replies() === 1 ? "reply" : "replies"}</span>
    <Show when={working()} fallback={
      <span class="room-thread-link-meta">{props.thread.closed ? "Closed · " : ""}Last reply{last()}</span>
    }>
      <span class="room-thread-link-meta live"><ThreadWorking />
        <span>{names().length ? namesSentence(names()) + (names().length === 1 ? " is working" : " are working") : "Working"}</span></span>
    </Show>
    <span class="room-thread-link-go" aria-hidden="true">{props.thread.closed ? "Reopen thread" : "View thread"}<Icon name="chevron-right" /></span>
  </button>;
}

/** The source message above a thread's feed: muted, clamped to three lines. */
export function RoomThreadFork(props: {
  fork: NonNullable<RoomThread["fork"]>; agents: RoomAgentProfile[]; people: RoomPerson[]; onShowInRoom: () => void;
}) {
  const agent = () => props.agents.find((item) => item.name === props.fork.authorName);
  const sourceTime = () => {
    const timestamp = props.fork.timestamp;
    if (timestamp === undefined) return "";
    const day = formatFeedDay(timestamp, Date.now(), { recentWeekdays: true });
    const time = clock.format(timestamp);
    return " · " + (day === "Today" ? time : day + " " + time);
  };
  return <div class="room-thread-fork" role="group" aria-label={`Thread opened from ${props.fork.authorName}’s message`}>
    <span class="room-thread-fork-lead"><Face kind={agent() ? "agent" : "user"} name={props.fork.authorName} size={32} agents={props.agents} people={props.people} /></span>
    <div class="room-thread-fork-meta">
      <b>{props.fork.authorName}</b><span>in Room{sourceTime()}</span>
      <Button variant="ghost" classList={{ "room-thread-fork-jump": true }} onClick={props.onShowInRoom}>Show in room</Button>
    </div>
    <p class="room-thread-fork-text">{props.fork.text}</p>
  </div>;
}
