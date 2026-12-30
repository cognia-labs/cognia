# Cognia bash shell integration.
#
# Emits OSC 633 sequences (`ESC ] 633 ; <C> ; <nonce> [; <arg>] BEL`) that
# `src-tauri/src/terminal/osc633.rs::Osc633Parser` parses. The renderer
# uses the resulting `IntegrationEvent`s to decorate tabs (running ⇄
# exit 0 ⇄ exit non-zero) and update the per-tab cwd badge.
#
# We're invoked through `bash --rcfile <this-script>`, which replaces
# `~/.bashrc` as the interactive rc. The first block below re-sources the
# user's rc files so their customisations still apply.

# Headless sessions must be deterministic: user prompt frameworks and DEBUG
# traps can emit their own output or replace the integration hooks. Visible
# terminal sessions still retain the user's normal interactive setup.
if [ -z "$COGNIA_TERM_HEADLESS" ]; then
  if [ -n "$COGNIA_BASH_LOGIN" ]; then
    unset COGNIA_BASH_LOGIN
    if [ -r /etc/profile ]; then
      . /etc/profile
    fi
    if [ -r "$HOME/.bash_profile" ]; then
      . "$HOME/.bash_profile"
    elif [ -r "$HOME/.bash_login" ]; then
      . "$HOME/.bash_login"
    elif [ -r "$HOME/.profile" ]; then
      . "$HOME/.profile"
    fi
  else
    if [ -f /etc/bash.bashrc ]; then
      . /etc/bash.bashrc
    fi
    if [ -f "$HOME/.bashrc" ]; then
      . "$HOME/.bashrc"
    fi
  fi
else
  unset COGNIA_BASH_LOGIN
fi

# No nonce → nothing to gate sequences on; bail silently. The user still
# gets a normal interactive shell.
if [ -z "$COGNIA_TERM_NONCE" ]; then
  return 2>/dev/null || true
fi

__cognia_term_emit() {
  # $1 = command letter (A/B/C/D/P)
  printf '\033]633;%s;%s\a' "$1" "$COGNIA_TERM_NONCE"
}

__cognia_term_emit_with() {
  # $1 = command letter, $2 = extra payload (exit code, Cwd=…)
  printf '\033]633;%s;%s;%s\a' "$1" "$COGNIA_TERM_NONCE" "$2"
}

# DEBUG fires for each simple command. Arm it once after the last prompt
# hook so a compound command has one start and one end.
__cognia_term_phase=prompt

__cognia_term_preexec() {
  if [ "$__cognia_term_phase" != ready ]; then return; fi
  if [ "$BASH_COMMAND" = "__cognia_term_precmd" ]; then
    __cognia_term_phase=prompt
    return
  fi
  __cognia_term_phase=running
  __cognia_term_emit C
}

__cognia_term_precmd() {
  local last_exit=$?
  if [ "$__cognia_term_phase" = running ]; then
    __cognia_term_emit_with D "$last_exit"
  fi
  __cognia_term_phase=prompt
  __cognia_term_emit_with P "Cwd=$PWD"
}

# The headless capture path anchors output when it writes the command and only
# needs the command-end marker. Avoiding DEBUG there also prevents commands
# executed inside the hook from looking like nested user commands.
if [ -z "$COGNIA_TERM_HEADLESS" ]; then
  trap '__cognia_term_preexec' DEBUG
  __cognia_term_after_prompt=ready
else
  __cognia_term_after_prompt=running
fi

if [ "${#PROMPT_COMMAND[@]}" -gt 1 ]; then
  PROMPT_COMMAND=(__cognia_term_precmd "${PROMPT_COMMAND[@]}" "__cognia_term_phase=$__cognia_term_after_prompt")
else
  PROMPT_COMMAND=$'__cognia_term_precmd\n'"${PROMPT_COMMAND-}"$'\n'"__cognia_term_phase=$__cognia_term_after_prompt"
fi
unset __cognia_term_after_prompt

# Decorate PS1 with the prompt-start (A) and prompt-end (B) markers.
# `\[...\]` brackets the non-printing escapes so bash's line-editor still
# computes the correct prompt width.
__cognia_term_ps1_a=$'\033]633;A;'${COGNIA_TERM_NONCE}$'\a'
__cognia_term_ps1_b=$'\033]633;B;'${COGNIA_TERM_NONCE}$'\a'
PS1="\\[${__cognia_term_ps1_a}\\]${PS1}\\[${__cognia_term_ps1_b}\\]"

unset __cognia_term_ps1_a
unset __cognia_term_ps1_b
