# bash completion cho dartc-website
# Cài: /usr/share/bash-completion/completions/dartc-website
# hoặc source trực tiếp trong ~/.bashrc

_dartc_website_complete() {
  local cur cmd
  cur="${COMP_WORDS[COMP_CWORD]}"
  cmd="${COMP_WORDS[1]:-}"

  # Hoàn tất tên thư mục cho: dartc-website run <Tab>
  if [[ "$cmd" == "run" && "$COMP_CWORD" -eq 2 ]]; then
    compopt -o dirnames 2>/dev/null
    COMPREPLY=( $(compgen -d -- "$cur") )
    return 0
  fi

  # Lệnh con
  if [[ "$COMP_CWORD" -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "-h --help -v --version run site visitors check admin start stop restart status logs man" -- "$cur") )
    return 0
  fi

  # Tùy chọn theo từng lệnh
  case "$cmd" in
    visitors)
      COMPREPLY=( $(compgen -W "-w --watch --json -i --ip -u --ua -h --help" -- "$cur") )
      ;;
    check)
      COMPREPLY=( $(compgen -W "--json -h --help" -- "$cur") )
      ;;
    admin)
      if [[ "$COMP_CWORD" -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "reset on off status log trust-usb unlock -h --help" -- "$cur") )
      else
        COMPREPLY=( $(compgen -W "-h --help" -- "$cur") )
      fi
      ;;
    *)
      COMPREPLY=( $(compgen -W "-h --help" -- "$cur") )
      ;;
  esac
}

complete -F _dartc_website_complete dartc-website
