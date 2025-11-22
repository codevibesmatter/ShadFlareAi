#!/bin/bash

# Session directory management
DATE=$(date '+%Y-%m-%d')
DATE_DIR="$CLAUDE_PROJECT_DIR/sessions/${DATE}"
mkdir -p "$DATE_DIR"

ACTIVE_SESSION_FILE="$CLAUDE_PROJECT_DIR/sessions/.active-session"
if [ -f "$ACTIVE_SESSION_FILE" ]; then
    ACTIVE_SESSION=$(cat "$ACTIVE_SESSION_FILE")
    if [ -d "$ACTIVE_SESSION" ]; then
        PLAN_FILE="$ACTIVE_SESSION/plan.md"
        # Continuing existing session
        if [ -f "$PLAN_FILE" ]; then
            cat << EOF
📋 **Continuing Session:** $(basename "$ACTIVE_SESSION")

**Existing Plan:** $PLAN_FILE

Review the current plan and continue working on incomplete goals.
EOF
            exit 0
        fi
    fi
fi

# Create new session
SESSION_NUM=1
LAST_SESSION=$(ls -d ${DATE_DIR}/session-* 2>/dev/null | sort -V | tail -1)
if [ -n "$LAST_SESSION" ]; then
    LAST_NUM=$(basename "$LAST_SESSION" | sed 's/session-//')
    SESSION_NUM=$((LAST_NUM + 1))
fi

NEW_SESSION_DIR="${DATE_DIR}/session-${SESSION_NUM}"
mkdir -p "$NEW_SESSION_DIR"
echo "$NEW_SESSION_DIR" > "$CLAUDE_PROJECT_DIR/sessions/current-session"
echo "$NEW_SESSION_DIR" > "$ACTIVE_SESSION_FILE"

PLAN_FILE="$NEW_SESSION_DIR/plan.md"

# THIS IS THE CRITICAL PART - OUTPUT INSTRUCTIONS TO CLAUDE
cat << 'EOF'
# 🎯 NEW SESSION - PLANNING REQUIRED

**Session Directory:** Created for today's work

## Before Any Coding:

1. **Understand the Request** - What does the user actually want?
2. **Check Current State** - Read relevant files to understand what exists
3. **Create a Plan** - Make a numbered list of steps
4. **Get Approval** - Present plan, wait for user to confirm

## Current Project Context:

**Tech Stack:**
- Frontend: React 19 + TanStack Router
- Backend: Cloudflare Workers + Hono + Durable Objects
- Database: Neon Postgres + Drizzle ORM
- AI: Cloudflare Agents SDK + Vercel AI SDK
- Storage: R2 + Cloudflare AI Search

**Recent Fixes:**
- ✅ AI Chat streaming now working (fixed API key injection in Workers)
- ✅ Model provider selection (Claude, GPT, Grok)
- ✅ Comprehensive debug logging added

**Current Focus:**
Continue improving AI chat features and UX

## Your First Task:

Ask the user: "What would you like to work on this session?"

Then create a plan with numbered goals and save it to plan.md before starting any work.

**DO NOT write code until the user approves your plan.**
EOF
