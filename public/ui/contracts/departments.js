// Generated from ui/contracts/departments.ts by npm run build:ui.
// What Admin → Departments reads and writes (type-only): the organization's departments, each with
// its managers and members (src/web/routes/departments.ts over src/gateway/departments.ts).
//
//   GET    /api/departments                                 DepartmentsList
//   POST   /api/departments            { name }             DepartmentChange (201)
//   PATCH  /api/departments/:id        { name }             DepartmentChange
//   DELETE /api/departments/:id                             DepartmentDeleted
//   PUT    /api/departments/:id/people { managers, members } DepartmentChange
//   PUT    /api/departments/:id/skills { active, available } DepartmentChange
//
// A refusal is a DepartmentRefusal: 400 `invalid` (a name or a list that cannot be stored, or a skill
// that cannot be given to a department), 403 `forbidden` (not a manager of it or an admin), 404
// `not-found`, 409 `duplicate` (the name is taken), 400 `unknown-user` (a person newly added who is
// not an approved user or an admin). People are named by user id and the name their user record
// carries; no answer carries anything secret. Every field the page shows is checked again in
// ui/admin-pages/departments/model.ts, so an older or partial answer renders rather than breaks.
export {};
