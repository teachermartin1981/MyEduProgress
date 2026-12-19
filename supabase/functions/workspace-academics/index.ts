import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });


const makePac = () => {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join("");
};
const hashPac = async (pac: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pac));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });

  const url = Deno.env.get("SUPABASE_URL")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return reply(401, { error: "Please sign in." });

  const userClient = createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } });
  const { data: { user }, error: authError } = await userClient.auth.getUser(token);
  if (authError || !user) return reply(401, { error: "Your session is invalid." });
  const db = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return reply(400, { error: "Invalid request body." }); }
  const workspaceId = String(body.workspace_id || "");
  if (!workspaceId) return reply(400, { error: "Workspace is required." });

  const { data: membership, error: memberError } = await db.from("workspace_memberships")
    .select("id, role, workspaces!inner(workspace_type, owner_user_id, status)")
    .eq("workspace_id", workspaceId).eq("user_id", user.id).eq("active", true).maybeSingle();
  if (memberError || !membership) return reply(403, { error: "You do not have access to this workspace." });
  const ws = membership.workspaces as unknown as { workspace_type: string; owner_user_id: string; status: string };
  if (ws.status !== "active") return reply(403, { error: "This workspace is not active." });
  const isOwner = ws.owner_user_id === user.id;
  const canManage = isOwner || membership.role === "owner" || membership.role === "admin";
  const activityActions = ["list_activities", "create_activity", "update_activity", "set_activity_status", "get_class_credentials", "list_maths_progress", "reset_student_pac", "generate_missing_class_pacs"];
  if (body.action !== "list" && !activityActions.includes(String(body.action)) && !canManage) return reply(403, { error: "Only the workspace owner or administrator can manage classes and student records." });

  if (body.action === "list") {
    const [{ data: classes, error: classError }, { data: students, error: studentError }, { data: teacherMemberships, error: membershipError }, { data: assignments, error: teacherError }] = await Promise.all([
      db.from("workspace_classes").select("id, name, active, academic_year_id, created_at").eq("workspace_id", workspaceId).order("name"),
      db.from("workspace_students").select("id, student_number, display_name, status, created_at, workspace_class_enrollments(id, class_id, enrolled_at, ended_at, workspace_classes(name))").eq("workspace_id", workspaceId).order("student_number"),
      db.from("workspace_memberships").select("id, user_id, role, created_at").eq("workspace_id", workspaceId).eq("active", true).eq("role", "teacher").order("created_at"),
      db.from("workspace_class_teachers").select("id, class_id, membership_id").eq("workspace_id", workspaceId)
    ]);
    if (classError || studentError || teacherError || membershipError) return reply(500, { error: "Could not load class records." });
    const userIds = (teacherMemberships || []).map((m: any) => m.user_id);
    const { data: profiles, error: profileError } = userIds.length
      ? await db.from("profiles").select("id, full_name").in("id", userIds)
      : { data: [], error: null };
    if (profileError) return reply(500, { error: "Could not load teacher profiles." });
    const classById = new Map((classes || []).map((c: any) => [c.id, c]));
    const teachers = (teacherMemberships || []).map((m: any) => {
      const profile = (profiles || []).find((p: any) => p.id === m.user_id);
      const assigned = (assignments || []).filter((a: any) => a.membership_id === m.id).map((a: any) => classById.get(a.class_id)).filter(Boolean);
      return { membership_id: m.id, user_id: m.user_id, full_name: profile?.full_name || "Teacher", assigned_classes: assigned };
    });
    return reply(200, { classes, students, teachers, active_teacher_count: teachers.length });
  }


  if (body.action === "list_activities") {
    const { data: activities, error } = await db.from("learning_activities")
      .select("id, workspace_id, category_code, title, description, activity_type, cefr_level, learning_objective, status, created_by, created_at, updated_at, activity_skill_components(id, category_code, is_assessed, weight), activity_standards(id, standard_id, alignment_type, rationale, verified_by, verified_at, standards(id, code, title, descriptor, framework_id, verified, standards_frameworks(code, name)))")
      .eq("workspace_id", workspaceId).order("updated_at", { ascending: false });
    if (error) return reply(500, { error: "Could not load activities." });
    return reply(200, { activities: activities || [] });
  }
  if (body.action === "list_maths_progress") {
    const { data: progressRows, error: progressError } = await db.from("maths_practice_progress")
      .select("student_id,completed_lessons,best_score,attempt_count,last_score,last_level,last_attempt_at,updated_at")
      .eq("workspace_id", workspaceId).eq("module_key", "fraction-mastery-v1")
      .order("updated_at", { ascending: false });
    if (progressError) return reply(500, { error: "Could not load maths progress." });
    let visibleRows: any[] = progressRows || [];
    let enrolments: any[] = [];
    if (!canManage) {
      const { data: assigned, error: assignedError } = await db.from("workspace_class_teachers")
        .select("class_id").eq("workspace_id", workspaceId).eq("membership_id", membership.id);
      if (assignedError) return reply(500, { error: "Could not verify your assigned classes." });
      const classIds = (assigned || []).map((row: any) => row.class_id);
      if (!classIds.length) return reply(200, { progress: [] });
      const { data: activeEnrolments, error: enrolmentError } = await db.from("workspace_class_enrollments")
        .select("student_id,class_id,workspace_classes(name)")
        .eq("workspace_id", workspaceId).in("class_id", classIds).is("ended_at", null);
      if (enrolmentError) return reply(500, { error: "Could not load your class students." });
      enrolments = activeEnrolments || [];
      const allowedStudents = new Set(enrolments.map((row: any) => row.student_id));
      visibleRows = visibleRows.filter((row: any) => allowedStudents.has(row.student_id));
    } else {
      const { data: activeEnrolments, error: enrolmentError } = await db.from("workspace_class_enrollments")
        .select("student_id,class_id,workspace_classes(name)")
        .eq("workspace_id", workspaceId).is("ended_at", null);
      if (enrolmentError) return reply(500, { error: "Could not load class information." });
      enrolments = activeEnrolments || [];
    }
    const studentIds = [...new Set(visibleRows.map((row: any) => row.student_id))];
    if (!studentIds.length) return reply(200, { progress: [] });
    const { data: students, error: studentError } = await db.from("workspace_students")
      .select("id,student_number,display_name").eq("workspace_id", workspaceId).in("id", studentIds);
    if (studentError) return reply(500, { error: "Could not load student details." });
    const studentMap = new Map((students || []).map((row: any) => [row.id, row]));
    const classMap = new Map(enrolments.map((row: any) => [row.student_id, (row.workspace_classes as any)?.name || ""]));
    const result = visibleRows.map((row: any) => {
      const student: any = studentMap.get(row.student_id) || {};
      return {
        student_id: row.student_id,
        student_number: student.student_number || "",
        display_name: student.display_name || "Student",
        class_name: classMap.get(row.student_id) || "",
        completed_lessons: row.completed_lessons || [],
        best_score: Number(row.best_score || 0),
        attempt_count: Number(row.attempt_count || 0),
        last_score: row.last_score === null ? null : Number(row.last_score),
        last_level: row.last_level || null,
        last_attempt_at: row.last_attempt_at || null
      };
    });
    return reply(200, { progress: result });
  }

  if (body.action === "create_activity") {
    const title = String(body.title || "").trim(), category = String(body.category_code || "");
    const type = String(body.activity_type || "practice"), cefr = body.cefr_level ? String(body.cefr_level) : null;
    const skills = Array.isArray(body.skills) ? body.skills.map((x: any) => String(x)) : [];
    const validCategories = ["writing","reading","listening","spelling","grammar","speaking","mixed"];
    const validSkills = ["writing","reading","listening","spelling","grammar","speaking"];
    if (title.length < 2 || title.length > 180 || !validCategories.includes(category) || !["practice","assessment","placement","teacher_led"].includes(type))
      return reply(400, { error: "Enter a valid activity title, category and type." });
    if (cefr && !["Pre-A1","A1","A2","B1","B2","C1","C2"].includes(cefr)) return reply(400, { error: "Choose a valid CEFR level." });
    if ((category === "mixed" && (skills.length < 2 || skills.some((s: string) => !validSkills.includes(s)) || new Set(skills).size !== skills.length)) ||
        (category !== "mixed" && skills.length && (skills.length !== 1 || skills[0] !== category)))
      return reply(400, { error: "Mixed Skills needs at least two different skill areas." });
    const { data: activity, error } = await db.from("learning_activities").insert({
      workspace_id: workspaceId, category_code: category, title,
      description: String(body.description || "").trim() || null,
      activity_type: type, cefr_level: cefr,
      learning_objective: String(body.learning_objective || "").trim() || null,
      status: "draft", created_by: user.id
    }).select("id, workspace_id, category_code, title, description, activity_type, cefr_level, learning_objective, status, created_by, created_at, updated_at").single();
    if (error) return reply(400, { error: error.message });
    const componentSkills = category === "mixed" ? skills : [category];
    const { error: skillError } = await db.from("activity_skill_components").insert(componentSkills.map((s: string) => ({ activity_id: activity.id, category_code: s, is_assessed: true })));
    if (skillError) { await db.from("learning_activities").delete().eq("id", activity.id).eq("workspace_id", workspaceId); return reply(400, { error: skillError.message }); }
    return reply(200, { activity });
  }
  if (body.action === "update_activity") {
    const activityId = String(body.activity_id || "");
    const { data: existing } = await db.from("learning_activities").select("id, created_by").eq("id", activityId).eq("workspace_id", workspaceId).maybeSingle();
    if (!existing) return reply(404, { error: "Activity not found." });
    if (!canManage && existing.created_by !== user.id) return reply(403, { error: "You can only edit activities you created." });
    const title = String(body.title || "").trim(), category = String(body.category_code || "");
    const type = String(body.activity_type || "practice"), cefr = body.cefr_level ? String(body.cefr_level) : null;
    const skills = Array.isArray(body.skills) ? body.skills.map((x: any) => String(x)) : [];
    const validCategories = ["writing","reading","listening","spelling","grammar","speaking","mixed"];
    const validSkills = ["writing","reading","listening","spelling","grammar","speaking"];
    if (title.length < 2 || title.length > 180 || !validCategories.includes(category) ||
        !["practice","assessment","placement","teacher_led"].includes(type) ||
        (cefr && !["Pre-A1","A1","A2","B1","B2","C1","C2"].includes(cefr)))
      return reply(400, { error: "Activity details are invalid." });
    if ((category === "mixed" && (skills.length < 2 || skills.some((s: string) => !validSkills.includes(s)) || new Set(skills).size !== skills.length)) ||
        (category !== "mixed" && skills.length && (skills.length !== 1 || skills[0] !== category)))
      return reply(400, { error: "Choose at least two skills for Mixed Skills, or the matching skill for a single-skill activity." });
    const { error } = await db.from("learning_activities").update({
      title, category_code: category, activity_type: type, cefr_level: cefr,
      description: String(body.description || "").trim() || null,
      learning_objective: String(body.learning_objective || "").trim() || null,
      updated_at: new Date().toISOString()
    }).eq("id", activityId).eq("workspace_id", workspaceId);
    if (error) return reply(400, { error: error.message });
    await db.from("activity_skill_components").delete().eq("activity_id", activityId);
    const components = category === "mixed" ? skills : [category];
    const { error: skillError } = await db.from("activity_skill_components").insert(components.map((s: string) => ({ activity_id: activityId, category_code: s, is_assessed: true })));
    if (skillError) return reply(400, { error: skillError.message });
    return reply(200, { success: true });
  }
  if (body.action === "set_activity_status") {
    const activityId = String(body.activity_id || ""), status = String(body.status || "");
    if (!["draft","published","archived"].includes(status)) return reply(400, { error: "Invalid activity status." });
    const { data: existing } = await db.from("learning_activities").select("id, created_by").eq("id", activityId).eq("workspace_id", workspaceId).maybeSingle();
    if (!existing) return reply(404, { error: "Activity not found." });
    if (!canManage && existing.created_by !== user.id) return reply(403, { error: "You can only manage activities you created." });
    const { error } = await db.from("learning_activities").update({ status, updated_at: new Date().toISOString() }).eq("id", activityId).eq("workspace_id", workspaceId);
    if (error) return reply(400, { error: error.message });
    return reply(200, { success: true });
  }



  if (body.action === "generate_missing_class_pacs") {
    const classId = String(body.class_id || "");
    const { data: cls } = await db.from("workspace_classes").select("id,name").eq("id",classId).eq("workspace_id",workspaceId).maybeSingle();
    if (!cls) return reply(404, { error: "Class not found." });
    if (!canManage) {
      const { data: assignment } = await db.from("workspace_class_teachers").select("id").eq("workspace_id",workspaceId).eq("class_id",classId).eq("membership_id",membership.id).maybeSingle();
      if (!assignment) return reply(403, { error: "You can only generate access codes for your assigned classes." });
    }
    const { data: enrolments, error } = await db.from("workspace_class_enrollments")
      .select("student_id").eq("workspace_id",workspaceId).eq("class_id",classId).is("ended_at",null);
    if (error) return reply(500, { error: "Could not load class students." });
    const ids = (enrolments||[]).map((e:any)=>e.student_id);
    if (!ids.length) return reply(200, { generated_count: 0 });
    const { data: existing, error: existingError } = await db.from("workspace_student_credentials").select("student_id").eq("workspace_id",workspaceId).in("student_id",ids);
    if (existingError) return reply(500, { error: "Could not check existing access codes." });
    const existingIds = new Set((existing||[]).map((x:any)=>x.student_id));
    const missing = ids.filter((id:string)=>!existingIds.has(id));
    const rows = await Promise.all(missing.map(async (id:string)=>{
      const pac=makePac();
      return {student_id:id,workspace_id:workspaceId,pac_hash:await hashPac(pac),pac_value:pac,last_reset_by:user.id};
    }));
    if (rows.length) {
      const { error: insertError } = await db.from("workspace_student_credentials").insert(rows);
      if (insertError) return reply(400, { error: "Could not generate all missing access codes: "+insertError.message });
    }
    return reply(200, { generated_count: rows.length });
  }

  if (body.action === "get_class_credentials") {
    const classId = String(body.class_id || "");
    const { data: cls } = await db.from("workspace_classes").select("id,name").eq("id",classId).eq("workspace_id",workspaceId).maybeSingle();
    if (!cls) return reply(404, { error: "Class not found." });
    if (!canManage) {
      const { data: assignment } = await db.from("workspace_class_teachers").select("id").eq("workspace_id",workspaceId).eq("class_id",classId).eq("membership_id",membership.id).maybeSingle();
      if (!assignment) return reply(403, { error: "You can only view access codes for classes assigned to you." });
    }
    const { data: enrolments, error } = await db.from("workspace_class_enrollments")
      .select("student_id, workspace_students!inner(id,student_number,display_name,status)")
      .eq("workspace_id",workspaceId).eq("class_id",classId).is("ended_at",null);
    if (error) return reply(500, { error: "Could not load class access codes." });
    const studentIds = (enrolments||[]).map((e:any)=>e.student_id);
    const { data: credentials, error: credentialError } = studentIds.length
      ? await db.from("workspace_student_credentials").select("student_id,pac_value,updated_at").eq("workspace_id",workspaceId).in("student_id",studentIds)
      : { data: [], error: null };
    if (credentialError) return reply(500, { error: "Could not load student access codes." });
    const byStudent = new Map((credentials||[]).map((c:any)=>[c.student_id,c]));
    const students = (enrolments||[]).map((e:any)=>({ ...e.workspace_students, pac: byStudent.get(e.student_id)?.pac_value || null }));
    return reply(200, { class: cls, students });
  }

  if (body.action === "reset_student_pac") {
    const studentId = String(body.student_id || "");
    const { data: enrolment } = await db.from("workspace_class_enrollments")
      .select("class_id").eq("workspace_id",workspaceId).eq("student_id",studentId).is("ended_at",null).maybeSingle();
    if (!enrolment) return reply(404, { error: "Student's active class was not found." });
    if (!canManage) {
      const { data: assignment } = await db.from("workspace_class_teachers").select("id").eq("workspace_id",workspaceId).eq("class_id",enrolment.class_id).eq("membership_id",membership.id).maybeSingle();
      if (!assignment) return reply(403, { error: "You can only manage access codes for students in your assigned classes." });
    }
    const pac = makePac();
    const pacHash = await hashPac(pac);
    const { error } = await db.from("workspace_student_credentials").upsert({
      student_id: studentId, workspace_id: workspaceId, pac_hash: pacHash, pac_value: pac,
      updated_at: new Date().toISOString(), last_reset_by: user.id
    }, { onConflict: "student_id" });
    if (error) return reply(400, { error: error.message });
    return reply(200, { student_id: studentId, pac });
  }

  if (body.action === "create_class") {
    const name = String(body.name || "").trim();
    if (name.length < 1 || name.length > 120) return reply(400, { error: "Class name must be between 1 and 120 characters." });
    const yearId = body.academic_year_id ? String(body.academic_year_id) : null;
    if (yearId) {
      const { data: year } = await db.from("workspace_academic_years").select("id").eq("id", yearId).eq("workspace_id", workspaceId).maybeSingle();
      if (!year) return reply(400, { error: "Selected academic year does not belong to this workspace." });
    }
    const { data, error } = await db.from("workspace_classes").insert({ workspace_id: workspaceId, name, academic_year_id: yearId }).select("id, name, active, academic_year_id").single();
    if (error) return reply(400, { error: error.message });
    return reply(200, { class: data });
  }


  if (body.action === "rename_class") {
    const classId = String(body.class_id || "");
    const name = String(body.name || "").trim();
    if (name.length < 1 || name.length > 120) return reply(400, { error: "Class name must be between 1 and 120 characters." });
    const { data, error } = await db.from("workspace_classes").update({ name })
      .eq("id", classId).eq("workspace_id", workspaceId).select("id,name,active,academic_year_id").maybeSingle();
    if (error || !data) return reply(400, { error: error?.message || "Class not found." });
    return reply(200, { class: data });
  }

  if (body.action === "archive_class") {
    const classId = String(body.class_id || "");
    const { data, error } = await db.from("workspace_classes").update({ active: false }).eq("id", classId).eq("workspace_id", workspaceId).select("id").maybeSingle();
    if (error || !data) return reply(400, { error: error?.message || "Class not found." });
    return reply(200, { success: true });
  }

  if (body.action === "add_student") {
    const studentNumber = String(body.student_number || "").trim();
    const displayName = String(body.display_name || "").trim();
    const classId = String(body.class_id || "");
    if (!studentNumber || studentNumber.length > 60 || displayName.length < 1 || displayName.length > 120 || !classId) return reply(400, { error: "Enter a student number, name and class." });
    const { data: cls } = await db.from("workspace_classes").select("id").eq("id", classId).eq("workspace_id", workspaceId).eq("active", true).maybeSingle();
    if (!cls) return reply(400, { error: "Choose an active class in this workspace." });
    const { data: student, error } = await db.from("workspace_students").insert({ workspace_id: workspaceId, student_number: studentNumber, display_name: displayName }).select("id, student_number, display_name, status").single();
    if (error) return reply(400, { error: error.message.includes("workspace_students_workspace_id_student_number_key") ? "That student number already exists in this workspace." : error.message });
    const { error: enrollError } = await db.from("workspace_class_enrollments").insert({ workspace_id: workspaceId, class_id: classId, student_id: student.id });
    if (enrollError) { await db.from("workspace_students").delete().eq("id", student.id).eq("workspace_id", workspaceId); return reply(400, { error: enrollError.message }); }
    const pac = makePac();
    const pacHash = await hashPac(pac);
    const { error: credentialError } = await db.from("workspace_student_credentials").insert({ student_id: student.id, workspace_id: workspaceId, pac_hash: pacHash, pac_value: pac, last_reset_by: user.id });
    if (credentialError) return reply(400, { error: "Student was added, but their access code could not be created. Use Generate PAC to retry." });
    return reply(200, { student, pac });
  }

  if (body.action === "bulk_add_students") {
    const classId = String(body.class_id || "");
    const raw = Array.isArray(body.students) ? body.students : [];
    if (!classId || raw.length < 1 || raw.length > 500) return reply(400, { error: "Select a class and provide between 1 and 500 students." });
    const { data: cls } = await db.from("workspace_classes").select("id").eq("id", classId).eq("workspace_id", workspaceId).eq("active", true).maybeSingle();
    if (!cls) return reply(400, { error: "Choose an active class in this workspace." });
    const parsed = raw.map((s: any) => ({ workspace_id: workspaceId, student_number: String(s.student_number || "").trim(), display_name: String(s.display_name || "").trim() }));
    if (parsed.some(s => !s.student_number || s.student_number.length > 60 || !s.display_name || s.display_name.length > 120)) return reply(400, { error: "Every row needs a student number and name." });
    if (new Set(parsed.map(s => s.student_number)).size !== parsed.length) return reply(400, { error: "The import contains duplicate student numbers." });
    const { data: created, error } = await db.from("workspace_students").insert(parsed).select("id, student_number, display_name");
    if (error) return reply(400, { error: error.message });
    const enrollments = created.map(s => ({ workspace_id: workspaceId, class_id: classId, student_id: s.id }));
    const { error: enrollError } = await db.from("workspace_class_enrollments").insert(enrollments);
    if (enrollError) { await db.from("workspace_students").delete().in("id", created.map(s => s.id)).eq("workspace_id", workspaceId); return reply(400, { error: enrollError.message }); }
    const credentialRows = await Promise.all(created.map(async (s:any) => {
      const pac = makePac();
      return { student_id: s.id, workspace_id: workspaceId, pac_hash: await hashPac(pac), pac_value: pac, last_reset_by: user.id, _pac: pac };
    }));
    const { error: credentialError } = await db.from("workspace_student_credentials").insert(credentialRows.map(({_pac,...row}:any)=>row));
    if (credentialError) return reply(400, { error: "Students were imported, but access codes could not be created. Use Generate PAC for the affected students." });
    const accessCodes = credentialRows.map((row:any) => ({ student_id: row.student_id, pac: row._pac }));
    return reply(200, { created_count: created.length, students: created, access_codes: accessCodes });
  }

  if (body.action === "assign_teacher") {
    const classId = String(body.class_id || "");
    const membershipId = String(body.membership_id || "");
    const { data: cls } = await db.from("workspace_classes").select("id").eq("id", classId).eq("workspace_id", workspaceId).maybeSingle();
    const { data: teacher } = await db.from("workspace_memberships").select("id, role").eq("id", membershipId).eq("workspace_id", workspaceId).eq("active", true).maybeSingle();
    if (!cls || !teacher || teacher.role !== "teacher") return reply(400, { error: "Choose a valid active teacher and class." });
    const { error } = await db.from("workspace_class_teachers").upsert({ workspace_id: workspaceId, class_id: classId, membership_id: membershipId }, { onConflict: "class_id,membership_id" });
    if (error) return reply(400, { error: error.message });
    return reply(200, { success: true });
  }

  if (body.action === "move_student") {
    const studentId = String(body.student_id || "");
    const classId = String(body.class_id || "");
    const { error } = await db.rpc("move_workspace_student", {
      p_workspace_id: workspaceId,
      p_student_id: studentId,
      p_target_class_id: classId
    });
    if (error) return reply(400, { error: error.message });
    return reply(200, { success: true });
  }

  return reply(400, { error: "Unknown action." });
});