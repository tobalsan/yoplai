import { Icon } from "../components/ui/Icon";
import { Show, createMemo, createSignal } from "solid-js";
import { signOut, useSession } from "./client";
import { UserAvatar } from "../components/UserAvatar";
import { SidebarAccountMenu } from "../components/SidebarAccountMenu";

type SidebarAccountPanelProps = {
  hideArchive?: boolean;
};

type SessionUser = {
  name?: string | null;
  email?: string | null;
  image?: string | null;
};

export default function SidebarAccountPanel(props: SidebarAccountPanelProps) {
  const session = useSession();
  const [isSigningOut, setIsSigningOut] = createSignal(false);
  const user = createMemo(() => (session().data?.user ?? null) as SessionUser | null);

  async function handleSignOut() {
    setIsSigningOut(true);
    try {
      await signOut();
    } finally {
      window.location.assign("/login");
    }
  }

  return (
    <Show when={user()}>
      {(currentUser) => (
        <SidebarAccountMenu
          hideArchive={props.hideArchive}
          avatar={<UserAvatar class="sidebar-account-avatar" name={currentUser().name} email={currentUser().email} image={currentUser().image} />}
          name={currentUser().name ?? "Signed in"}
          detail={currentUser().email}
          logout={
            <button type="button" class="account-menu-item" role="menuitem" onClick={() => void handleSignOut()} disabled={isSigningOut()}>
              <Icon name="log-out" aria-hidden="true" />
              {isSigningOut() ? "Signing out…" : "Sign out"}
            </button>
          }
        />
      )}
    </Show>
  );
}
