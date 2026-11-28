export type FeedbackIntent = "fix" | "discuss";

export interface ReviewItemInput {
  readonly viewKey: string;
  readonly intent: FeedbackIntent;
  readonly filePath: string;
  readonly previousPath?: string;
  readonly snippet: string;
  readonly comment?: string;
}

export interface ReviewItem extends ReviewItemInput {
  readonly id: number;
}

/** Pure, testable staging queue for multi-snippet FIX / DISCUSS prompt feedback. */
export class ReviewQueue {
  private itemsList: ReviewItem[] = [];
  private nextId = 1;

  get count(): number { return this.itemsList.length; }
  get items(): readonly ReviewItem[] { return this.itemsList; }

  add(input: ReviewItemInput): ReviewItem {
    const comment = input.comment?.trim();
    const item: ReviewItem = {
      id: this.nextId++,
      viewKey: input.viewKey,
      intent: input.intent,
      filePath: input.filePath,
      ...(input.previousPath ? { previousPath: input.previousPath } : {}),
      snippet: input.snippet,
      ...(comment ? { comment } : {}),
    };
    this.itemsList = [...this.itemsList, item];
    return item;
  }

  setLastComment(comment: string | undefined): boolean {
    const last = this.itemsList.at(-1);
    if (!last) return false;
    const trimmed = comment?.trim();
    const updated: ReviewItem = {
      id: last.id,
      viewKey: last.viewKey,
      intent: last.intent,
      filePath: last.filePath,
      ...(last.previousPath ? { previousPath: last.previousPath } : {}),
      snippet: last.snippet,
      ...(trimmed ? { comment: trimmed } : {}),
    };
    this.itemsList = [...this.itemsList.slice(0, -1), updated];
    return true;
  }

  clear(): void {
    this.itemsList = [];
  }

  summary(): string {
    const fix = this.itemsList.filter(i => i.intent === "fix").length;
    const discuss = this.itemsList.length - fix;
    const parts: string[] = [];
    if (fix > 0) parts.push(`${fix} FIX`);
    if (discuss > 0) parts.push(`${discuss} DISCUSS`);
    return `${this.itemsList.length} staged (${parts.join(", ")})`;
  }

  /** Format all staged items for appending to the native editor without auto-sending. */
  formatForEditor(activeViewKey?: string): string | undefined {
    if (this.itemsList.length === 0) return undefined;
    return this.itemsList.map(item => {
      const label = item.intent === "fix" ? "FIX" : "DISCUSS";
      const stale = activeViewKey !== undefined && item.viewKey !== activeViewKey ? " · stale" : "";
      const commentLine = item.comment ? `\nComment: ${item.comment}` : "";
      return `[${label}${stale}] ${item.snippet}${commentLine}`;
    }).join("\n\n");
  }
}
