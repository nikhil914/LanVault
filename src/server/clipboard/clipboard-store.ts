import { EventEmitter } from 'node:events';
import path from 'node:path';
import { LanVaultError } from '../../shared/errors.js';
import type { ClipboardState, NoteRecord } from '../../shared/types.js';
import { randomUuid } from '../security/tokens.js';
import { readJsonFile, writeJsonAtomic } from '../store/persist.js';

const MAX_CLIPBOARD_CHARS = 200_000;
const MAX_NOTE_CHARS = 20_000;
const MAX_NOTES = 200;

export class ClipboardStore extends EventEmitter {
  private readonly clipboardPath: string;
  private readonly notesPath: string;
  private clipboard: ClipboardState;
  private notes: NoteRecord[];

  constructor(dataDir: string) {
    super();
    this.clipboardPath = path.join(dataDir, 'clipboard.json');
    this.notesPath = path.join(dataDir, 'notes.json');
    this.clipboard = readJsonFile<ClipboardState>(this.clipboardPath, {
      text: '',
      updatedAt: 0,
      source: 'desktop',
      deviceId: null,
      deviceName: null
    });
    this.notes = readJsonFile<NoteRecord[]>(this.notesPath, []);
  }

  getClipboard(): ClipboardState {
    return this.clipboard;
  }

  setClipboard(input: {
    text: string;
    source: 'desktop' | 'mobile';
    deviceId: string | null;
    deviceName: string | null;
  }): ClipboardState {
    if (typeof input.text !== 'string') {
      throw new LanVaultError('Clipboard text must be a string.', 400, 'BAD_INPUT');
    }
    if (input.text.length > MAX_CLIPBOARD_CHARS) {
      throw new LanVaultError('Clipboard text is too large.', 413, 'TOO_LARGE');
    }
    this.clipboard = {
      text: input.text,
      updatedAt: Date.now(),
      source: input.source,
      deviceId: input.deviceId,
      deviceName: input.deviceName
    };
    writeJsonAtomic(this.clipboardPath, this.clipboard);
    this.emit('clipboard', this.clipboard);
    return this.clipboard;
  }

  listNotes(): NoteRecord[] {
    return [...this.notes].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  addNote(input: { text: string; source: 'desktop' | 'mobile'; deviceName: string | null }): NoteRecord {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) {
      throw new LanVaultError('Note text is required.', 400, 'BAD_INPUT');
    }
    if (text.length > MAX_NOTE_CHARS) {
      throw new LanVaultError('Note is too large.', 413, 'TOO_LARGE');
    }
    const now = Date.now();
    const note: NoteRecord = {
      id: randomUuid(),
      text,
      createdAt: now,
      updatedAt: now,
      source: input.source,
      deviceName: input.deviceName
    };
    this.notes.push(note);
    if (this.notes.length > MAX_NOTES) {
      this.notes = this.notes.slice(-MAX_NOTES);
    }
    writeJsonAtomic(this.notesPath, this.notes);
    this.emit('notes');
    return note;
  }

  deleteNote(id: string): boolean {
    const before = this.notes.length;
    this.notes = this.notes.filter((note) => note.id !== id);
    if (this.notes.length === before) {
      return false;
    }
    writeJsonAtomic(this.notesPath, this.notes);
    this.emit('notes');
    return true;
  }
}
