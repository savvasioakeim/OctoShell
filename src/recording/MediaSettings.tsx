// What the Media workspace has in Settings.
import { browserStore, useAgentsBrowse } from "../browser/browserStore";
import { LoginList } from "../browser/LoginList";
import { Section, ToggleRow } from "../settings/SettingsPage";
import { LookFields, LookSample } from "./LookFields";
import { recordingStore, useRecording } from "./recordingStore";

/** What agents may do here. Also a tab of the workspace itself. */
export function AgentSwitches() {
  const { agents } = useRecording();
  const browse = useAgentsBrowse();
  return (
    <div className="flex flex-col gap-3">
      <ToggleRow
        label="Agents may record"
        desc="They film a window or a page of what they make, always without sound. It counts from their next message, or their next conversation with Codex and Gemini."
        checked={agents}
        onChange={(on) => recordingStore.setAgents(on)}
      />
      <ToggleRow
        label="Agents may use a browser"
        desc="They test what they make in a window of Edge or Chrome that is only theirs, without your accounts and tabs. You see it and can use it too. Pages of this computer open freely, for any other site you are asked."
        checked={browse}
        onChange={(on) => browserStore.setOn(on)}
      />
      {browse && <LoginList />}
    </div>
  );
}

export function MediaAgentsTab() {
  return (
    <Section title="What agents may do" desc="Recording, a browser of their own, and sign-ins for tests.">
      <AgentSwitches />
    </Section>
  );
}

export function PromosTab() {
  const { look } = useRecording();
  const set = (l: typeof look) => recordingStore.setLook(l);
  return (
    <Section title="Look of promos" desc="Font, size, colours and place of the texts, the highlights and the resolution of new promos. Those you have stay as they are: each has its own look, under its pencil. You can drag the text in the picture.">
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <LookSample look={look} onChange={set} />
        <LookFields look={look} onChange={set} />
      </div>
    </Section>
  );
}
