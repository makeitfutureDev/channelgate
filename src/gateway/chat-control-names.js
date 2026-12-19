// Only immediate commands bypass a busy lane. A goal with a task is normal work.
export const CHAT_CONTROL = /^\/(?:goal(?:\s+(?:status|clear|stop))?|persistent(?:\s+(?:on|off|status))?|doctor(?:\s+(?:context|skills))?|memory|usage|mcp|skills|context(?:\s+all)?|rewind(?:\s+[\s\S]*)?|btw(?:\s+[\s\S]*)?)\s*$/i;
export const CHAT_HELP = "/goal <task> or /goal status|stop, /persistent on|off|status or <task>, /doctor [context|skills|instructions|prompt-audit|fix], /memory, /context all, /skills, /mcp, /usage, /plan <task>, /learn, /btw <question>, /rewind [N]";
