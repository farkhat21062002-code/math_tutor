import { bigint, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

// Lessons created by teachers through the /add_lesson command in Telegram.
// Built-in lessons live in lessons.json and are bundled with the server.
export const lessons = pgTable("lessons", {
  id: text().primaryKey(),
  data: jsonb().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Conversation state per Telegram chat (current lesson step, lesson draft, etc.).
export const chatStates = pgTable("chat_states", {
  chatId: bigint("chat_id", { mode: "number" }).primaryKey(),
  state: text(),
  data: jsonb().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
