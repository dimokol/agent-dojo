#!/usr/bin/env zsh
# Homebrew's old versions: what `brew cleanup` would remove, and whether anything still runs from them.
#   zsh brew-old.sh --list    one line per old version: bytes<TAB>path (read-only)
#   zsh brew-old.sh --apply   check again for use, then run brew cleanup
#
# Why: brew cleanup removes a version that still runs, such as a database upgraded but not
# restarted. It cleans everything in one go, so one version in use holds the whole clean-up.
# --apply changes nothing and exits 1 when a version is in use, or when lsof or ps can't tell.
# The download cache (~/Library/Caches/Homebrew) isn't listed: the scan gives it its own row.

emulate -L zsh
setopt extended_glob
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1

list() {  # "Would remove: /opt/homebrew/Cellar/foo/1.0 (1,234 files, 1.5GB)" -> bytes<TAB>path
  local l p s n
  brew cleanup -n 2>/dev/null | while IFS= read -r l; do
    [[ $l == 'Would remove: /'*' ('*[0-9](B|KB|MB|GB)')' ]] || continue
    l=${l#Would remove: }; p=${l% \(*}; s=${${l##*[ \(]}%\)}
    [[ $p == "$HOME/Library/Caches/Homebrew"/* ]] && continue
    n=${${s%%[KMGB]*}//,/}
    case $s in *GB) s=1e9 ;; *MB) s=1e6 ;; *KB) s=1e3 ;; *) s=1 ;; esac
    printf '%.0f\t%s\n' $(( n * s )) "$p"
  done
}

case $1 in
  --list) list ;;
  --apply)
    old=(${(f)"$(list | cut -f2-)"})
    (( $#old )) || { print "Homebrew has no old versions left"; exit 0; }
    open=$(lsof -Fn 2>/dev/null | sed -n 's/^n//p'); cmds=$(ps -axo command= 2>/dev/null)
    [[ -n $open && -n $cmds ]] || { print -u2 "lsof or ps printed nothing, so nothing can be checked for use; nothing removed."; exit 1; }
    for p in $old; do
      grep -qF -- "$p/" <<< "$open"$'\n'"$cmds" && { print "HELD   $p  (a process runs from it or has a file open in it; restart that and try again)"; exit 1; }
    done
    brew cleanup ;;
  *) print -u2 "usage: zsh brew-old.sh --list | --apply"; exit 2 ;;
esac
