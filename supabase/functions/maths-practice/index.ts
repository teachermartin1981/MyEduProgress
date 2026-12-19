import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const sha256 = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed." });

  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const db = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return reply(400, { error: "Invalid request body." }); }

  const token = String(body.session_token || "").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) return reply(401, { error: "Please sign in again." });
  const { data: session, error: sessionError } = await db.from("workspace_student_sessions")
    .select("id,workspace_id,student_id,expires_at,revoked_at,workspace_students!inner(status,workspaces!inner(status))")
    .eq("token_hash", await sha256(token)).maybeSingle();
  if (sessionError || !session || session.revoked_at || new Date(session.expires_at).getTime() <= Date.now())
    return reply(401, { error: "Your student session has expired. Please sign in again." });
  const studentRow = session.workspace_students as unknown as { status: string; workspaces: { status: string } };
  if (studentRow.status !== "active" || studentRow.workspaces.status !== "active")
    return reply(403, { error: "This student account is not active." });

  const moduleKey = String(body.module_key || "");
  if (moduleKey !== "fraction-mastery-v1") return reply(400, { error: "Unknown maths module." });
  const scope = { workspace_id: session.workspace_id, student_id: session.student_id, module_key: moduleKey };
  const { data: current, error: readError } = await db.from("maths_practice_progress")
    .select("completed_lessons,best_score,attempt_count,last_score,last_level,last_attempt_at")
    .match(scope).maybeSingle();
  if (readError) return reply(500, { error: "Could not load your maths progress." });

  if (body.action === "get_progress") {
    return reply(200, {
      completed_lessons: current?.completed_lessons || [],
      best_score: Number(current?.best_score || 0),
      attempt_count: Number(current?.attempt_count || 0),
      last_score: current?.last_score === null || current?.last_score === undefined ? null : Number(current.last_score),
      last_level: current?.last_level || null,
      last_attempt_at: current?.last_attempt_at || null,
    });
  }

  if (body.action === "save_progress") {
    const lessons = Array.isArray(body.completed_lessons)
      ? [...new Set(body.completed_lessons.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < 8))].sort((a,b) => a-b)
      : (current?.completed_lessons || []);
    const best = Number(body.best_score ?? current?.best_score ?? 0);
    if (!Number.isFinite(best) || best < 0 || best > 100) return reply(400, { error: "Invalid best score." });
    const { error } = await db.from("maths_practice_progress").upsert({
      ...scope,
      completed_lessons: lessons,
      best_score: Math.max(Number(current?.best_score || 0), best),
      attempt_count: Number(current?.attempt_count || 0),
      last_score: current?.last_score ?? null,
      last_level: current?.last_level ?? null,
      last_attempt_at: current?.last_attempt_at ?? null,
      updated_at: new Date().toISOString(),
    }, { onConflict: "workspace_id,student_id,module_key" });
    if (error) return reply(500, { error: "Your lesson progress could not be saved." });
    return reply(200, { success: true, completed_lessons: lessons });
  }

  if (body.action === "save_attempt") {
    const level = String(body.practice_level || "");
    if (!["foundation", "intermediate", "entrance", "all"].includes(level))
      return reply(400, { error: "Invalid practice level." });
    const questionCount = Number(body.question_count);
    const correctCount = Number(body.correct_count);
    if (!Number.isInteger(questionCount) || questionCount < 1 || questionCount > 10 ||
        !Number.isInteger(correctCount) || correctCount < 0 || correctCount > questionCount)
      return reply(400, { error: "Invalid practice result." });
    const score = Math.round(correctCount / questionCount * 10000) / 100;
    const rawAnswers = Array.isArray(body.answers) ? body.answers.slice(0, 10) : [];
    const answers = rawAnswers.map((item: any) => ({
      question: String(item?.question || "").slice(0, 500),
      selected: Number.isInteger(item?.selected) && item.selected >= 0 && item.selected <= 3 ? item.selected : null,
    }));
    const { error: attemptError } = await db.from("maths_practice_attempts").insert({
      ...scope, practice_level: level, score_percent: score,
      correct_count: correctCount, question_count: questionCount, answers,
    });
    if (attemptError) return reply(500, { error: "Your practice result could not be saved." });
    const nextCount = Number(current?.attempt_count || 0) + 1;
    const { error: progressError } = await db.from("maths_practice_progress").upsert({
      ...scope,
      completed_lessons: current?.completed_lessons || [],
      best_score: Math.max(Number(current?.best_score || 0), score),
      attempt_count: nextCount,
      last_score: score,
      last_level: level,
      last_attempt_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: "workspace_id,student_id,module_key" });
    if (progressError) return reply(500, { error: "The attempt was recorded, but your progress summary could not be updated." });
    return reply(200, { success: true, score_percent: score, attempt_count: nextCount });
  }

  return reply(400, { error: "Unknown action." });
});
