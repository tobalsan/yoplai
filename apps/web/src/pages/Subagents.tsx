import { SubagentsSettings } from "../components/SubagentsSettings";
import "./AccountPage.css";

export default function Subagents() {
  return <main class="account-page subagents-page" aria-labelledby="subagents-page-title">
    <header class="account-page-header">
      <h1 id="subagents-page-title">Subagents</h1>
      <p>Models your agents can hand work to.</p>
    </header>
    <SubagentsSettings place="this computer" />
  </main>;
}
