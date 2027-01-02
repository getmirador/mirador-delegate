/**
 * Mirador's canvas plugin API, version 38, as this plugin uses it, with what it takes from version 40 where there is any.
 * Mirador doesn't publish these types yet, so this is a subset of its shared/canvas-plugins.ts.
 */

/**
 * Where a plugin's item shows: among the canvas's pages, or in the tab beside the canvas that holds the agent's plan,
 * above the plan, where the newest one the user hasn't dismissed is the one shown.
 */
export type PluginItemPlacement = "page" | "tab";

export const pluginItemPlacements: PluginItemPlacement[] = ["page", "tab"];

/** Where an item that opens with room goes: the canvas pane full screen, over the chat, or beside it. */
export type ItemRoom = "fullscreen" | "beside";

export const itemRooms: ItemRoom[] = ["fullscreen", "beside"];

/** A kind of item a plugin's canvas view draws. */
export interface PluginItemType<Data = unknown> {
  /** A character or two, for the canvas's list of pages and its header. */
  icon: string;
  placement: PluginItemPlacement;
  /** An item in the tab: how far along it is in a few characters, e.g. "3/5", for the tab's toggle. */
  count?(data: Data): string;
  /** What came of the item in a few words, such as a review's verdict, shown beside its title in the canvas's bar and list. */
  outcome?(data: Data): string | undefined;
  /**
   * A new item takes room and shows the canvas if it was hidden: full screen, or with `setting`, where that setting of
   * the plugin's says, whose choices are the rooms, "fullscreen" and "beside" the chat.
   */
  opensWithRoom?: boolean | { setting: string };
  /**
   * The item's data as the canvas lists it, e.g. without a run of the plugin's that Mirador's restart cut short, which
   * the plugin's host code would otherwise still show as running.
   */
  listed?(item: PluginItem<Data>): Data;
}

/** An item a plugin published in a conversation's canvas, as its host code sees it. */
export interface PluginItem<Data = unknown> {
  id: string;
  type: string;
  title: string;
  data: Data;
  createdAt: number;
  /** The user took it out of the tab. */
  dismissed: boolean;
  /** When the agent last changed it in place, from a tool; null until it does. */
  agentEditedAt: number | null;
}

/** A plugin's item as its host code and its view see it, without what only Mirador keeps. */

/** The conversation a plugin's code runs for, and its items in the canvas there. */
export interface CanvasPluginContext<Data = unknown> {
  conversationId: string;
  /** The plugin's items in the conversation, oldest first. */
  items(): PluginItem<Data>[];
  /** Changes one of them in place. Made while a tool runs, it is the agent's change, and the tab's toggle flashes for it. */
  change(itemId: string, change: { title?: string; data?: Data }): PluginItem<Data>;
  /** What the plugin keeps across conversations and restarts, such as how its views were laid out; values are JSON. */
  storage: CanvasPluginStorage;
  /**
   * What the conversation's profile set for one of the plugin's profile settings, else its default; for a setting whose
   * choices are the profiles, that profile's name. Null for none, or for a profile since deleted.
   */
  profileSetting(id: string): string | null;
  /** The tokens and cost of a conversation this plugin started from this one, so far. Throws for any other. */
  usageOf(conversationId: string): ConversationUsage;
}

export interface CanvasPluginStorage {
  get(key: string): unknown;
  /** Undefined takes the key out. */
  set(key: string, value: unknown): void;
}

export interface CanvasActionContext<Data = unknown> extends CanvasPluginContext<Data> {
  /** Sends the agent a message, as if the user wrote it; `afterTurn` keeps it queued until the agent's turn ends. */
  prompt(text: string, options?: { afterTurn?: boolean }): Promise<void>;
}

export interface CanvasToolContext<Data = unknown> extends CanvasPluginContext<Data> {
  /** Shows a new item, of one of the plugin's types, in the canvas. */
  publish(item: { type: string; title: string; data: Data }): PluginItem<Data>;
  /** Sends the agent a message, as if the user wrote it; `afterTurn` keeps it queued until the agent's turn ends. */
  prompt(text: string, options?: { afterTurn?: boolean }): Promise<void>;
  /**
   * Starts a conversation in this one's workspace on the profile of that name, with `prompt` as its first message, and
   * bypassing permissions if this one does; it shows above this one's composer and under it in the sidebar, and the
   * plugin's `replied` hears when it ends its work. Throws, naming the profiles there are, when none has that name, and
   * when a plugin's tool started this conversation, which keeps to one level of them.
   */
  startConversation(start: {
    profile: string;
    prompt: string;
    /** The conversation's title, its first line cut to 60 characters. */
    title?: string;
    /**
     * A model, by id or name, matched to the agent's models as Mirador matches them, e.g. "opus", over the profile's
     * own. One the agent doesn't offer leaves the agent's own and shows the user why in that conversation.
     */
    model?: string;
    /** An effort the conversation's model offers, e.g. "high"; skipped on a model that has no effort. */
    effort?: string;
    /** "own": run in a git worktree of its own rather than sharing this conversation's working directory. */
    worktree?: "own" | { from: string };
  }): Promise<StartedConversation>;
  /**
   * Stops the turn of a conversation this plugin started from this one; its `replied` then hears it end as "stopped".
   * Does nothing for one whose work already ended. Throws for a conversation this plugin didn't start from this one.
   */
  stopConversation(conversationId: string): Promise<void>;
}

export interface StartedConversation {
  id: string;
  /** The profile's name as Mirador has it. */
  profile: string;
  /** The git worktree it works in: its own, when started with worktree, or the caller's, when the caller works in one. */
  worktree?: { folder: string; branch: string };
}

/** The model and effort a delegated conversation actually ran on. */
export interface RanOn {
  model: { id: string; name: string };
  effort: string | null;
}

/**
 * The agent's last message in the turn, null when it said nothing in words; `ended` says how the turn ended. `problem`,
 * which plugin API 40 brought, is why a failed turn failed, where Mirador knows.
 */
export interface ConversationReply {
  text: string | null;
  ended: "finished" | "stopped" | "failed";
  ranOn?: RanOn;
  problem?: string;
}

/** The tokens a conversation's turns took, summed, and its cost where its agent reports one. */
export interface ConversationUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  /** What the agent last reported the whole conversation cost, such as Claude Code does; null when it reports none. */
  cost: { amount: number; currency: string } | null;
  /** The turns that reported tokens. */
  turns: number;
}

/** A tool the agent calls on the canvas server, next to show, ask and the rest. */
export interface CanvasTool<Data = unknown> {
  description: string;
  /** JSON Schema of an object: the tool's arguments, which Mirador checks before calling run. */
  input: Record<string, unknown>;
  /** Resolves to the text the agent gets. What it throws reaches the agent as a tool error, so its message should say what would work. */
  run(input: unknown, context: CanvasToolContext<Data>): string | Promise<string>;
  /** Not in the agent's tool list, for a tool rarely called: the agent reads its description and input schema through use_tool, and runs it the same way, on every agent. */
  onDemand?: boolean;
}

/** What a plugin adds for one conversation from what its profile set, as `guidanceFor` answers. */
export interface ProfileGuidance {
  instructions?: string;
  often?: string;
  /**
   * Tools of the plugin's own, by name, that go straight into this conversation's tool list, with their descriptions,
   * rather than through use_tool, which still runs them. Plugin API 37 brought it.
   */
  directTools?: string[];
  /**
   * A short line the agent hears with each message the user sends, before it: what the agent should keep in mind turn
   * after turn, which instructions alone lose over a long conversation. Messages from plugins, jobs and Mirador itself go
   * without it. Plugin API 37 brought it.
   */
  reminder?: string;
}

/** What the agent hears with the user's next message; heard() runs once that message went. */
export interface CanvasPluginNote {
  text: string;
  heard(): void;
}

export interface PluginBackgroundContext {
  /** What the plugin keeps across conversations and restarts; values are JSON. */
  storage: CanvasPluginStorage;
  /**
   * Stops a conversation this plugin started from any caller, without needing a tool call's context (e.g. to enforce
   * a persisted time limit after a host restart). Absent on Mirador versions before API 46.
   */
  stopStarted?(conversationId: string): Promise<void>;
  /** Aborts when the plugin is replaced or removed while Mirador runs. Absent on Mirador versions before API 45. */
  stopped?: AbortSignal;
}

/**
 * What a plugin's canvas host module exports. Mirador calls it in its own process; every call is guarded, and what a
 * call throws goes to whoever caused it, the agent or the view, as its message.
 */
export interface CanvasHost<Data = unknown> {
  /** The kinds of item the plugin's tools publish, by name. */
  items: Record<string, PluginItemType<Data>>;
  /** By name, which is the tool's name on the canvas server: lower case, digits and underscores. */
  tools: Record<string, CanvasTool<Data>>;
  /**
   * A line each, e.g. "- checklist: …", for the canvas server's instructions and for what Claude Code and pi are told
   * when Settings ask for the canvas often.
   */
  guidance?: {
    instructions?: string;
    often?: string;
    /**
     * What the plugin does and when to reach for it, in one short line without the plugin's name, e.g. "edit videos and
     * images on a timeline; when the user wants a clip cut, joined or captioned." A plugin that gives it loads on request,
     * on every agent: a conversation is told that line alone, and `often` with a note to load it first, and gets
     * `instructions` once its agent calls plugin_load with the plugin's name, or use_tool reaches one of its tools, or
     * once the plugin starts a conversation or gives guidanceFor its profile. Its tools run through use_tool either way.
     */
    summary?: string;
  };
  /** The user's action in an item's view, sent with `mirador.send`; resolves to what send resolves to in the view. */
  action?(item: PluginItem<Data>, action: unknown, context: CanvasActionContext<Data>): unknown;
  /** What the agent should hear of with the user's next message, such as what the user did in an item. */
  note?(context: CanvasPluginContext<Data>): CanvasPluginNote | null;
  /**
   * Once, when a conversation one of the plugin's tools started ends the turn its first message began, or the turn a
   * restart of Mirador resumed it in; the context is the conversation that started it. A turn cut short by a crash
   * reports as failed at the next start.
   */
  replied?(started: StartedConversation, reply: ConversationReply, context: CanvasActionContext<Data>): void | Promise<void>;
  /**
   * More lines of guidance for one conversation, from what its profile set, as `profileSetting` reads it; a conversation
   * a plugin's tool started gets none, and nor does a side chat or a room's.
   */
  guidanceFor?(profileSetting: (id: string) => string | null): ProfileGuidance | null;
  /**
   * What the plugin will do with these settings, in a few lines of markdown, as `setting` reads them: the What happens
   * box above the settings in Profiles, for the settings the dialog holds, saved or not, and in a conversation's
   * settings, for its own. Null for none. Mirador asks again whenever the settings change, and waits a second at most
   * for an answer it gets as a promise, so a plugin answers from the settings alone. The box shows on screen: say
   * whether a secret is set, never its value. Plugin API 38 brought it.
   */
  describeSettings?(setting: (id: string) => string | null): string | null | Promise<string | null>;
  /** Runs once when Mirador starts or reloads the plugin; re-arms persisted time limits across restarts. */
  background?(context: PluginBackgroundContext): void | Promise<void>;
}
