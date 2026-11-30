import type { Track, PendingSong, SearchResult, RoomMode } from "../../shared/types";

export type { Track, PendingSong, SearchResult, RoomMode };

export type BasicResponse = {
  success: boolean;
  mode?: RoomMode;
  error?: string;
};

export type RoomKeyInfo = { passkey: string };

export type QueueSong = PendingSong & Partial<Track>;

export type EoTrackEndedResponse = {
  success: boolean;
  /** The room had already moved past the track this client was ending. */
  stale?: boolean;
  oldTrackId?: string | null;
  nextTrack: Track | null;
  upNext: Track | null;
};

export type SongUpdatedPayload = { id: string; title: string };

export type SearchSuggestionsResponse = {
  success: boolean;
  suggestions?: string[];
};

export type SearchSongsResponse = {
  success: boolean;
  results?: SearchResult[];
};

export interface PlayerRef {
  mute: () => void;
  unMute: () => void;
  playVideo: () => void;
  pauseVideo: () => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
}

export interface PlaybackControllerProps {
  roomId: string;
  nowPlaying: Track | null;
  upNext: Track | null;
  fullQueue: Track[];
  activePlayer: "A" | "B";
  hasPreviousTrack: boolean;
  onPlayerReady: (id: "A" | "B", player: PlayerRef) => void;
  onPlayerEnd: () => Promise<boolean>;
  onPrevious: () => Promise<boolean>;
  onGoToSearch: () => void;
  togglePlayback: (isPlaying: boolean) => void;
  /** Remove a queued track. The server event is admin-gated. */
  onRemoveTrack: (trackId: string) => void;
  onReorderTrack: (trackId: string, toIndex: number) => void;
  removingTrackId: string | null;
}

export interface ModerationQueueProps {
  pendingQueue: PendingSong[];
  processingId: string | null;
  editingId: string | null;
  editValue: string;
  setEditValue: (v: string) => void;
  handleApprove: (id: string) => void;
  handleDelete: (id: string) => void;
  startEditing: (song: PendingSong) => void;
  handleSaveEdit: (id: string) => void;
  setEditingId: (id: string | null) => void;
  onPreviewChange: (previewId: string | null) => void;
  onClearQueue?: () => void;
  pendingCount?: number;
}

export interface SongSearchProps {
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  searchLoading: boolean;
  searchResults: SearchResult[];
  suggestions: string[];
  onSelectSuggestion: (s: string) => void;
  handleAddSong: (song: SearchResult) => void;
  submittingId: string | null;
}
