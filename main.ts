import {
  App,
  Editor,
  MarkdownFileInfo,
  MarkdownView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  AbstractInputSuggest,
  debounce,
} from "obsidian";

// --- Interfaces & Defaults ---

interface AutoArchiveSettings {
  allowedFiles: string[];
  autoArchiveOnCheck: boolean;
  doneHeading: string;
}

const DEFAULT_SETTINGS: AutoArchiveSettings = {
  allowedFiles: [],
  autoArchiveOnCheck: true,
  doneHeading: "### Done",
};

interface TaskBlock {
  startLine: number;
  endLine: number; // inclusive
  lines: string[];
  targetDoneIdx: number;
}

// --- Main Plugin Class ---

export default class AutoArchiveDonePlugin extends Plugin {
  settings: AutoArchiveSettings = DEFAULT_SETTINGS;
  private isArchiving = false;

  async onload() {
    await this.loadSettings();

    // US8: Manual Command to trigger archiving
    this.addCommand({
      id: "archive-done-tasks",
      name: "Archive completed tasks to next ### Done",
      editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
        if (!ctx.file) return;
        const count = this.archiveTasksInEditor(editor, ctx, true);
        new Notice(
          count > 0
            ? `Archived ${count} completed task(s).`
            : "No completed tasks to archive."
        );
      },
    });

    // US8: Automatic archiving when marking a task as done
    const debouncedAutoArchive = debounce(
      (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
        if (!this.settings.autoArchiveOnCheck || this.isArchiving) return;
        if (!ctx.file || !this.isFileAllowed(ctx.file.path)) return;
        this.archiveTasksInEditor(editor, ctx, false);
      },
      350,
      true
    );

    this.registerEvent(
      this.app.workspace.on(
        "editor-change",
        (editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
          debouncedAutoArchive(editor, info);
        }
      )
    );

    // US4: Ensure ### Done headings are always collapsed when opening an allowed file
    this.registerEvent(
      this.app.workspace.on("file-open", (file: TFile | null) => {
        if (file && this.isFileAllowed(file.path)) {
          const view = this.app.workspace.getActiveViewOfType(MarkdownView);
          if (view && view.file?.path === file.path) {
            setTimeout(() => this.foldAllDoneHeadings(view.editor), 150);
          }
        }
      })
    );

    // US5: Settings Tab
    this.addSettingTab(new AutoArchiveSettingTab(this.app, this));
  }

  // US5: Check if file is in the allowed list
  isFileAllowed(filePath: string): boolean {
    return this.settings.allowedFiles.includes(filePath);
  }

  /**
   * Core Archiving Logic (US1, US2, US3, US4, US6, US7)
   */
  archiveTasksInEditor(
    editor: Editor,
    ctx: MarkdownView | MarkdownFileInfo,
    manualTrigger = false
  ): number {
    if (this.isArchiving) return 0;

    const file = ctx.file;
    if (!file) return 0;

    // US5: Restrict to selected files (warn if triggered manually on an unselected file)
    if (!this.isFileAllowed(file.path)) {
      if (manualTrigger) {
        new Notice(
          `"${file.path}" is not enabled in Auto Archive Done settings.`
        );
      }
      return 0;
    }

    const text = editor.getValue();
    const lines = text.split("\n");
    const targetHeading = this.settings.doneHeading.trim();
    const targetHeadingLevel =
      targetHeading.match(/^(#+)/)?.[1].length ?? 3;

    // US6: Find all ### Done headings. If none exist, do nothing.
    const doneHeadingIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() === targetHeading) {
        doneHeadingIndices.push(i);
      }
    }
    if (doneHeadingIndices.length === 0) {
      return 0;
    }

    // Helper: Find the end of a ### Done section (before next heading of level <= 3)
    const getSectionEndLine = (headingLine: number): number => {
      for (let i = headingLine + 1; i < lines.length; i++) {
        const match = lines[i].match(/^(#+)\s+/);
        if (match && match[1].length <= targetHeadingLevel) {
          return i - 1;
        }
      }
      return lines.length - 1;
    };

    // Helper: Check if a line index is already inside a ### Done section
    const isInsideDoneSection = (lineIdx: number): boolean => {
      for (const doneIdx of doneHeadingIndices) {
        const endIdx = getSectionEndLine(doneIdx);
        if (lineIdx >= doneIdx && lineIdx <= endIdx) {
          return true;
        }
      }
      return false;
    };

    // Helper: Calculate visual indentation (tabs = 4 spaces)
    const getIndentWidth = (line: string): number => {
      const leading = line.match(/^(\s*)/)?.[1] ?? "";
      let width = 0;
      for (const ch of leading) {
        width += ch === "\t" ? 4 : 1;
      }
      return width;
    };

    const taskRegex = /^(\s*)[-*+]\s+\[([^\]]*)\]/;
    const tasksToMove: TaskBlock[] = [];

    let i = 0;
    while (i < lines.length) {
      // Skip lines already inside a ### Done block
      if (isInsideDoneSection(i)) {
        i++;
        continue;
      }

      const line = lines[i];
      const match = line.match(taskRegex);

      if (match) {
        const rootIndent = getIndentWidth(line);
        const isRootChecked = match[2].trim().toLowerCase() === "x";

        // Gather all indented child lines (US2: subtasks & indented notes)
        let j = i + 1;
        while (j < lines.length) {
          const nextLine = lines[j];
          if (nextLine.trim() === "" || /^#+\s+/.test(nextLine)) {
            break;
          }
          const nextIndent = getIndentWidth(nextLine);
          if (nextIndent > rootIndent) {
            j++;
          } else {
            break;
          }
        }

        const blockLines = lines.slice(i, j);

        // US2: Verify root task AND all subtasks inside the block are marked as done
        let allSubtasksDone = isRootChecked;
        if (allSubtasksDone) {
          for (let k = 1; k < blockLines.length; k++) {
            const subMatch = blockLines[k].match(taskRegex);
            if (subMatch) {
              const isSubChecked = subMatch[2].trim().toLowerCase() === "x";
              if (!isSubChecked) {
                allSubtasksDone = false;
                break;
              }
            }
          }
        }

        if (allSubtasksDone) {
          // US3 & US7: Find the next ### Done heading after this task
          const nextDoneIdx = doneHeadingIndices.find((idx) => idx > i);
          if (nextDoneIdx !== undefined) {
            tasksToMove.push({
              startLine: i,
              endLine: j - 1,
              lines: blockLines,
              targetDoneIdx: nextDoneIdx,
            });
          }
        }

        // Advance cursor past the entire task block so child tasks aren't torn from unchecked parents
        i = j;
      } else {
        i++;
      }
    }

    if (tasksToMove.length === 0) {
      this.foldAllDoneHeadings(editor);
      return 0;
    }

    // Reconstruct the document with archived tasks moved under their target ### Done
    const linesToRemove = new Set<number>();
    const insertionsByDoneIdx = new Map<number, string[]>();

    for (const task of tasksToMove) {
      for (let l = task.startLine; l <= task.endLine; l++) {
        linesToRemove.add(l);
      }
      const existing = insertionsByDoneIdx.get(task.targetDoneIdx) ?? [];
      existing.push(...task.lines);
      insertionsByDoneIdx.set(task.targetDoneIdx, existing);
    }

    const newLines: string[] = [];
    for (let idx = 0; idx < lines.length; idx++) {
      if (linesToRemove.has(idx)) continue;

      newLines.push(lines[idx]);

      // Insert moved tasks immediately beneath their target ### Done heading
      if (insertionsByDoneIdx.has(idx)) {
        const toInsert = insertionsByDoneIdx.get(idx)!;
        newLines.push(...toInsert);
      }
    }

    const newText = newLines.join("\n");
    if (newText !== text) {
      this.isArchiving = true;
      const cursor = editor.getCursor();
      const scrollInfo = editor.getScrollInfo();

      let removedBeforeCursor = 0;
      for (const task of tasksToMove) {
        if (
          task.endLine < cursor.line &&
          task.targetDoneIdx > cursor.line
        ) {
          removedBeforeCursor += task.endLine - task.startLine + 1;
        }
      }

      editor.setValue(newText);

      const newCursorLine = Math.max(0, cursor.line - removedBeforeCursor);
      editor.setCursor({ line: newCursorLine, ch: cursor.ch });
      editor.scrollTo(scrollInfo.left, scrollInfo.top);

      // US4: Always collapse/re-collapse ### Done headings after archiving
      setTimeout(() => {
        this.foldAllDoneHeadings(editor);
        this.isArchiving = false;
      }, 50);
    }

    return tasksToMove.length;
  }

  /**
   * US4: Programmatically collapse all ### Done headings without moving the user's cursor.
   */
  foldAllDoneHeadings(editor: Editor) {
    const targetHeading = this.settings.doneHeading.trim();
    const cm = (editor as any).cm;

    // Attempt 1: Native CodeMirror 6 foldRange & foldEffect via Obsidian's internal folds API
    if (cm && cm.state) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const cmLanguage = require("@codemirror/language");
        if (cmLanguage && cmLanguage.foldEffect && cmLanguage.foldable) {
          const effects: any[] = [];
          const doc = cm.state.doc;

          for (let i = 1; i <= doc.lines; i++) {
            const lineObj = doc.line(i);
            if (lineObj.text.trim() === targetHeading) {
              const range = cmLanguage.foldable(
                cm.state,
                lineObj.from,
                lineObj.to
              );
              if (range) {
                effects.push(cmLanguage.foldEffect.of(range));
              }
            }
          }

          if (effects.length > 0) {
            cm.dispatch({ effects });
            return;
          }
        }
      } catch {
        // Fallback below if require("@codemirror/language") isn't exposed
      }
    }

    // Attempt 2: Fallback via Obsidian's fold command
    const lineCount = editor.lineCount();
    const currentCursor = editor.getCursor();
    let changedCursor = false;

    for (let i = 0; i < lineCount; i++) {
      if (editor.getLine(i).trim() === targetHeading) {
        editor.setCursor({ line: i, ch: 0 });
        (this.app as any).commands.executeCommandById("editor:fold-less");
        changedCursor = true;
      }
    }

    if (changedCursor) {
      editor.setCursor(currentCursor);
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

// --- US5: File Autocomplete Suggester & Settings Tab ---

class FileSuggest extends AbstractInputSuggest<TFile> {
  private inputEl: HTMLInputElement;

  constructor(app: App, inputEl: HTMLInputElement) {
    super(app, inputEl);
    this.inputEl = inputEl;
  }

  getSuggestions(query: string): TFile[] {
    const lowerQuery = query.toLowerCase();
    return this.app.vault
      .getMarkdownFiles()
      .filter((file) => file.path.toLowerCase().includes(lowerQuery))
      .slice(0, 25);
  }

  renderSuggestion(file: TFile, el: HTMLElement): void {
    el.setText(file.path);
  }

  selectSuggestion(file: TFile): void {
    this.inputEl.value = file.path;
    this.inputEl.trigger("input");
    this.close();
  }
}

class AutoArchiveSettingTab extends PluginSettingTab {
  plugin: AutoArchiveDonePlugin;

  constructor(app: App, plugin: AutoArchiveDonePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Auto Archive Done — Settings" });

    // US8: Toggle automatic archiving
    new Setting(containerEl)
      .setName("Auto-archive when checking a task")
      .setDesc(
        "Automatically move completed tasks under the next ### Done heading as soon as all checkboxes in the task block are checked."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoArchiveOnCheck)
          .onChange(async (value) => {
            this.plugin.settings.autoArchiveOnCheck = value;
            await this.plugin.saveSettings();
          })
      );

    // Target Heading Setting (defaults to ### Done)
    new Setting(containerEl)
      .setName("Target Done Heading")
      .setDesc("The exact Markdown heading used to collect done tasks.")
      .addText((text) =>
        text
          .setPlaceholder("### Done")
          .setValue(this.plugin.settings.doneHeading)
          .onChange(async (value) => {
            this.plugin.settings.doneHeading = value || "### Done";
            await this.plugin.saveSettings();
          })
      );

    // US5: File Selection List
    containerEl.createEl("h3", { text: "Enabled Files" });
    containerEl.createEl("p", {
      text: "Select the specific Markdown files where this plugin is allowed to run. No other files will be modified.",
      cls: "setting-item-description",
    });

    let fileInputValue = "";
    new Setting(containerEl)
      .setName("Add file to allowlist")
      .setDesc("Search for a Markdown file in your vault.")
      .addSearch((search) => {
        new FileSuggest(this.app, search.inputEl);
        search
          .setPlaceholder("path/to/note.md")
          .onChange((val) => (fileInputValue = val.trim()));
      })
      .addButton((btn) =>
        btn
          .setButtonText("Add File")
          .setCta()
          .onClick(async () => {
            if (
              fileInputValue &&
              !this.plugin.settings.allowedFiles.includes(fileInputValue)
            ) {
              this.plugin.settings.allowedFiles.push(fileInputValue);
              await this.plugin.saveSettings();
              this.display();
            }
          })
      );

    // Quick-add currently active file button
    const activeFile = this.app.workspace.getActiveFile();
    if (
      activeFile &&
      !this.plugin.settings.allowedFiles.includes(activeFile.path)
    ) {
      new Setting(containerEl)
        .setName(`Quick add current file: ${activeFile.path}`)
        .addButton((btn) =>
          btn.setButtonText("Add Current File").onClick(async () => {
            this.plugin.settings.allowedFiles.push(activeFile.path);
            await this.plugin.saveSettings();
            this.display();
          })
        );
    }

    // Render list of currently enabled files
    if (this.plugin.settings.allowedFiles.length === 0) {
      containerEl.createEl("p", {
        text: "No files selected yet. Add a file above to activate the plugin.",
        cls: "mod-warning",
      });
    } else {
      for (const filePath of this.plugin.settings.allowedFiles) {
        new Setting(containerEl).setName(filePath).addExtraButton((btn) =>
          btn
            .setIcon("trash")
            .setTooltip("Remove file")
            .onClick(async () => {
              this.plugin.settings.allowedFiles =
                this.plugin.settings.allowedFiles.filter((p) => p !== filePath);
              await this.plugin.saveSettings();
              this.display();
            })
        );
      }
    }
  }
}
