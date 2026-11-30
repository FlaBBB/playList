import { Server, Socket } from "socket.io";
import { sql } from "../db/client";
import { roomManager } from "../state/roomManager";
import { redisCache } from "../lib/redis";
import {
  addApprovedSong,
  approveSong,
  clearQueue,
  deleteSong,
  reorderQueue,
  updateSongTitle,
} from "../services/liveQueue/index";
import { broadcastQueue } from "./queueBroadcast";
import { isAdminForRoom } from "./adminSession";
import { generateUniquePasskey } from "../lib/passkey";
import { normalizeRoomMode } from "../services/rooms";

export function handleAdminEvents(io: Server, socket: Socket) {
  // Approve song request
  socket.on("approve_song", async (data: { roomId: string; songId: string }, callback) => {
    const { roomId, songId } = data;

    if (!roomId || !songId) {
      if (callback) callback({ success: false, error: "Missing fields" });
      return;
    }

    if (!isAdminForRoom(socket, roomId)) {
      if (callback) callback({ success: false, error: "Unauthorized" });
      return;
    }

    try {
      const result = await approveSong(roomId, songId);
      if (!result.ok) {
        if (callback) callback({ success: false, error: "Song not found or already processed" });
        return;
      }

      // A repeat approve is already in every client's queue, so broadcasting it
      // again would be noise rather than news.
      if (!("alreadyApproved" in result)) {
        io.to(`${roomId}:admin`).emit("song_approved", result.song);
        io.to(`${roomId}:participant`).emit("song_approved", result.song);
        io.to(`${roomId}:eo`).emit("song_approved", result.song);
      }

      if (callback) callback({ success: true, message: "Song approved", song: result.song });
    } catch (err) {
      console.error(err);
      if (callback) callback({ success: false, error: "Database error" });
    }
  });

  socket.on(
    "reorder_queue",
    async (data: { roomId: string; songId: string; toIndex: number }, callback) => {
      const { roomId, songId, toIndex } = data;
      if (!roomId || !songId || typeof toIndex !== "number") {
        if (callback) callback({ success: false, error: "Missing fields" });
        return;
      }
      if (!isAdminForRoom(socket, roomId)) {
        if (callback) callback({ success: false, error: "Unauthorized" });
        return;
      }

      try {
        const result = await reorderQueue(roomId, songId, toIndex);
        if (!result.ok) {
          if (callback) callback({ success: false, error: result.error });
          return;
        }
        await broadcastQueue(io, roomId);
        if (callback) callback({ success: true });
      } catch (err) {
        console.error(err);
        if (callback) callback({ success: false, error: "Database error" });
      }
    },
  );

  // Delete/Reject song request (Silently rejected from user's perspective, deleted entirely)
  socket.on("delete_song", async (data: { roomId: string; songId: string }, callback) => {
    const { roomId, songId } = data;

    if (!roomId || !songId) {
      if (callback) callback({ success: false, error: "Missing fields" });
      return;
    }

    if (!isAdminForRoom(socket, roomId)) {
      if (callback) callback({ success: false, error: "Unauthorized" });
      return;
    }

    try {
      const result = await deleteSong(roomId, songId);
      if (!result.ok) {
        if (callback) callback({ success: false, error: "Song not found" });
        return;
      }

      io.to(roomId).emit("song_deleted", { songId });
      if (result.song.status === "playing") {
        // Clear the in-memory copy too, or get_now_playing keeps returning a
        // song that no longer exists until the process restarts.
        roomManager.setNowPlaying(roomId, null);
        io.to(roomId).emit("now_playing_updated", null);
      }

      if (callback) callback({ success: true, message: "Song deleted" });
    } catch (err) {
      console.error(err);
      if (callback) callback({ success: false, error: "Database error" });
    }
  });

  // Edit song title
  socket.on(
    "edit_song",
    async (data: { roomId: string; songId: string; newTitle: string }, callback) => {
      const { roomId, songId, newTitle } = data;

      if (!roomId || !songId || !newTitle) {
        if (callback) callback({ success: false, error: "Missing fields" });
        return;
      }

      if (!isAdminForRoom(socket, roomId)) {
        if (callback) callback({ success: false, error: "Unauthorized" });
        return;
      }

      try {
        const result = await updateSongTitle(roomId, songId, newTitle);
        if (!result.ok) {
          if (callback) callback({ success: false, error: "Song not found" });
          return;
        }

        io.to(roomId).emit("song_updated", result.song);

        if (callback) callback({ success: true, song: result.song });
      } catch (err) {
        console.error(err);
        if (callback) callback({ success: false, error: "Database error" });
      }
    },
  );

  // Clear all pending and approved songs from the queue
  socket.on("clear_queue", async (data: { roomId: string; adminToken: string }, callback) => {
    const { roomId, adminToken } = data;
    if (!roomId || !adminToken) return callback?.({ success: false, error: "Missing fields" });

    try {
      const adminId = await redisCache.client.get(`admin_session:${adminToken}`);
      if (!adminId) return callback?.({ success: false, error: "Unauthorized" });

      const result = await clearQueue(roomId);
      if (!result.ok) {
        if (callback) callback({ success: false, error: "Failed to clear queue" });
        return;
      }

      console.log(`[ADMIN] Queue cleared for room ${roomId}: ${result.clearedCount} songs removed`);

      io.to(roomId).emit("queue_cleared", { roomId });
      io.to(roomId).emit("now_playing_updated", null);

      await broadcastQueue(io, roomId);

      if (callback) callback({ success: true, clearedCount: result.clearedCount });
    } catch (err) {
      console.error(err);
      if (callback) callback({ success: false, error: "Internal server error" });
    }
  });

  // Admin adds song directly to queue (no approval needed)
  socket.on(
    "admin_add_song",
    async (
      data: {
        roomId: string;
        youtubeId: string;
        title: string;
        author: string;
        adminToken: string;
      },
      callback,
    ) => {
      const { roomId, youtubeId, title, author, adminToken } = data;

      if (!roomId || !youtubeId || !title || !adminToken) {
        if (callback) callback({ success: false, error: "Missing fields" });
        return;
      }

      try {
        // Verify admin authorization
        const adminId = await redisCache.client.get(`admin_session:${adminToken}`);
        if (!adminId) {
          if (callback) callback({ success: false, error: "Unauthorized" });
          return;
        }

        const newSong = await addApprovedSong(roomId, {
          id: crypto.randomUUID(),
          youtubeId,
          title,
          author: author || "",
          submittedBy: adminId,
          createdAt: new Date().toISOString(),
        });

        console.log(`[ADMIN] Song directly added to queue for room ${roomId}: ${newSong.title}`);

        io.to(`${roomId}:admin`).emit("song_approved", newSong);
        io.to(`${roomId}:participant`).emit("song_approved", newSong);
        io.to(`${roomId}:eo`).emit("song_approved", newSong);

        // Send authoritative queue snapshot
        await broadcastQueue(io, roomId);

        if (callback) callback({ success: true, song: newSong });
      } catch (err) {
        console.error(err);
        if (callback) callback({ success: false, error: "Database error" });
      }
    },
  );

  // Create a new station (room)
  socket.on(
    "create_station",
    async (data: { roomId: string; adminToken: string; mode?: string }, callback) => {
      const { roomId, adminToken } = data;
      if (!roomId || !adminToken) return callback?.({ success: false, error: "Missing fields" });
      const mode = normalizeRoomMode(data.mode);

      try {
        const adminId = await redisCache.client.get(`admin_session:${adminToken}`);
        if (!adminId) return callback?.({ success: false, error: "Unauthorized" });

        // Check if room exists
        const existing = await sql`SELECT id FROM rooms WHERE id = ${roomId}`;
        if (existing.length > 0)
          return callback?.({ success: false, error: "Station ID already in use" });

        const generatedKey = await generateUniquePasskey();

        await sql`
        INSERT INTO rooms (id, passkey, owner_id, mode) 
        VALUES (${roomId}, ${generatedKey}, ${adminId}, ${mode})
      `;

        await redisCache.setRoomKey(roomId, generatedKey);
        roomManager.setPasskey(roomId, generatedKey);

        if (callback) callback({ success: true, roomId, passkey: generatedKey, mode });
      } catch (err) {
        console.error(err);
        if (callback) callback({ success: false, error: "Internal server error" });
      }
    },
  );

  // Get my stations
  // Delete a station and everything it owns. The songs table cascades on the
  // foreign key, but Redis and the in-memory room state do not, so both are
  // cleared explicitly or a recreated room would inherit the old queue.
  socket.on("delete_station", async (data: { roomId: string; adminToken: string }, callback) => {
    const { roomId, adminToken } = data;
    if (!roomId || !adminToken) return callback?.({ success: false, error: "Missing fields" });

    try {
      const adminId = await redisCache.client.get(`admin_session:${adminToken}`);
      if (!adminId) return callback?.({ success: false, error: "Unauthorized" });

      const owned = await sql`SELECT id FROM rooms WHERE id = ${roomId} AND owner_id = ${adminId}`;
      if (owned.length === 0) {
        return callback?.({ success: false, error: "Station not found" });
      }

      await sql`DELETE FROM songs WHERE room_id = ${roomId}`;
      await sql`DELETE FROM rooms WHERE id = ${roomId}`;

      await redisCache.deleteRoom(roomId);
      roomManager.forgetRoom(roomId);

      io.to(roomId).emit("station_deleted", { roomId });

      if (callback) callback({ success: true });
    } catch (err) {
      console.error("[ADMIN] delete_station failed:", err);
      if (callback) callback({ success: false, error: "Database error" });
    }
  });

  socket.on("get_my_stations", async (data: { adminToken: string }, callback) => {
    const { adminToken } = data;
    if (!adminToken) return callback?.({ success: false, error: "Missing token" });

    try {
      const adminId = await redisCache.client.get(`admin_session:${adminToken}`);
      if (!adminId) return callback?.({ success: false, error: "Unauthorized" });

      const rooms = await sql`
        SELECT id, passkey, mode, created_at as "createdAt"
        FROM rooms 
        WHERE owner_id = ${adminId}
        ORDER BY created_at DESC
      `;

      if (callback) callback({ success: true, stations: rooms });
    } catch (err) {
      console.error(err);
      if (callback) callback({ success: false, error: "Internal server error" });
    }
  });
}
