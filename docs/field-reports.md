# Report a problem

Hatchabot runs on other people's machines, where it meets setups nobody here
has. **Report a problem** turns what goes wrong there into a GitHub issue a
fix can start from, without the person having to know what to include.

## For the person running Hatchabot

Open your account menu (top right), then **Report a problem**:

1. Say what went wrong in a line, and what happened. Pick the agent if it is
   about one.
2. **Gather the details.** Hatchabot adds what a fix needs:
   - the version and how it is installed;
   - the platform;
   - `hatchabot doctor` (machine owner);
   - failures from the last three days;
   - for an agent, its state, model and last log lines.
3. **Read every line.** It becomes a **public** issue, and it stays public.
   Hatchabot masks what it can recognize, but no automatic masking can make
   free text fully safe. You are the last check.

   Masked, in your edits too, shown as `{path}`, `{name}` and so on:
   - keys: a whole block (`{key}`), from `-----BEGIN …` to the last line with the
     same label or, when it is cut off, to the end of its base64, in a journal's or a
     quote's lines too. Only real PEM headers (`Proc-Type:`, `DEK-Info:`, `Comment:`)
     and lines that look like base64 by their mix of characters or their length count,
     so a line of words ends it. A PuTTY key file (`.ppk`) goes the same way, from its
     first line or from `Private-Lines: N` to `Private-MAC:`, with the lines each
     `-Lines:` header counts (and more lines of base64 when the key was wrapped again),
     whatever the first line had before it on every line (an indent, a quote's `>`, a
     journal's or `docker logs --timestamps`' prefix, `cat -n`'s or `grep -n`'s numbers). A header named in a
     sentence, or headers with no key lines, stay. Also any long run of letters
     and digits or of base64 (`***`), and GitLab, Hugging Face and GitHub tokens by their
     start however short (`glpat-…`, `ghp_…`; `hf_…` with 8 characters after it and a
     capital or a digit among them, or 20 in any case, so `hf_transfer` stays);
   - settings named like a password, token or key, however short the value, quoted, escaped inside a string (`\"password\":\"…\"`) or written as a hash (`'password' => '…'`, `:password => …`), in curly, guillemet, CJK or fullwidth quotes (`“password”: “…”`, `password: «…»`, an apostrophe inside them too) or with a fullwidth colon:
     `PASSWORD=…`, `TOKEN2=…`, `SECRET_KEY_BASE=…`, `DB_PASS=…`, `PASS: …`, `GARDEN_KEY=…`, `Garden_Key=…`, `dbPass=…`, `DbPass=…`, `adminPASS=…`, `pw=…`, `routerPw=…`, `sshKey=…`, `"apiKey": "…"`, `"credentials": "…"`, Docker's quoted `"auth"` (including identity tokens), the
     options `--password …` and `--token …`, curl's `-u` or `--user` with a password (the entire shell word, including an empty user name), `mysql -p'…'` (the whole
     shell word), a path as the value, read as a path is (below) and masked whole as
     `***` (`token: /srv/Smith Family/x.pdf`, also on the next line or in brackets, which
     stay: `token: [***]`), though a log's message after a file's whole path stays
     (`token: *** failed while saving backup.tar`), and the closing backtick of inline code
     around a setting stays too (`token: ***`), a value after `Bearer` or `Basic` that reads as a token (a run of
     a token's characters, counting `=`, with a letter and a digit, digits alone, `=` at its end,
     a capital inside, or mixed case with a dash or underscore). Word-like compounds with
     underscores after Bearer go from eight characters. Hatchabot also masks quoted Laravel
     `env` defaults when the setting or the enclosing field is named like a credential, and
     `Cookie:` lines. A quote inside a quoted value (`"a\"b"`) does not end it, nor does a
     backslash at its end; in a setting's single or double quotes a backslash before the
     closing quote is kept in the value when a space or a separator follows (`'C:\'`), the quotes may be mixed (`\"pass":"…"`), and a value cut off
     before its closing quote goes to the end of its line. Code stays: an arrow function's
     body after `token =>` when it reads as code (`token => token.trim()`, `token => token && ok`),
     and a ternary's `? 'api-key' : cfg.mode`. A bare lowercase `pass` can be a test run's count, so
     `pass=12`, `pass=true`, `pass: ok` and `pass: word` stay; `pass=word`,
     `pass=1234` and `pass: x9` go;
   - a password after the bare word: `password hunter2` or `password 123456`, when
     it has a letter and a digit or is 4 digits or more. `password swordfish`
     can't be told from a sentence, so it stays. After a bare `token` or `api key`,
     and after `API key:`, `Secret key =` and the like (`access`, `private`, `client`,
     `signing`, `encryption` or `master key`), only with a letter and a digit
     (`max token 4096` and `API key: not set` stay);
   - credentials in the layouts the rules above read one way, by a last pass over what
     they give, which only adds masks and runs only as a draft leaves (the review panel,
     the link and the file), so a draft kept before is covered and a draft is kept as
     the rules above give it, read afresh each time with what is known by then: a
     setting with spaces around its separator (`PASSWORD= …`, `password : …`,
     `Uid=garden;PWD= …;`), judged as it would be without them, so `the token : expired`,
     `pass : ok`, a reference, code after `= ` and a mask already there (`PASSWORD= {path}`)
     stay, and a value the rules masked part of goes whole; the lines under a credential's
     name, after `password: |`, `>-`, a comment, nothing or a mask and words
     (`token: *** (expired)`) on the name's line, each line
     indented more than the name (blank lines between them too), also written in a string
     with `\n` (`password: ***  …\n  …`); and after `--password` or `--token` the whole
     shell word (`'a''b'`, `"a"b"c"`, `a\ b`, an escaped quote inside; in a JSON string,
     `{"cmd":"--password \"a b\" …"}`, the value with the rest of its line), then the
     word after it unless it is an option, a setting or a comment, and the rest of a path
     after that. What it costs: that word goes even when it was a sentence's
     (`--token *** now` shows as `--token *** ***`); an option's quoted value in a JSON
     string takes every later field on its line with it, as a failure's details are one
     line (`{"cmd":"restic --password \"a b\" backup","error":"…","code":17}` shows as
     `{"cmd":"restic --password ***`, the error message too); where a quote is left open
     the rest of the line goes; a spaced setting's value of more than 256 characters goes
     whole unless it is an option, a comment or the next setting; and the indented lines
     under a credential's line go, a stack trace's `at …` lines included
     (`token: *** (expired)` and the trace below it show as `token: *** ***` and `***` lines);
   - what the rules leave of a credential setting's value, by the same last pass: the word
     after the setting's mask, which was the rest of the value when an escaped space split it
     (`PASSWORD=plum\ pie`) or another setting's value when the mask of a folder with a space
     took that setting's name (`password=C:/x y/a),password: …`), unless it is an option, a
     setting (`api_key = …` with spaces round its `=` too), a key, a comment, an operator, masks alone or a sentence's word
     (`PASSWORD=*** in .env` stays), and after a mask in quotes, which is what the rules leave
     of a quoted value with an escaped quote in it (`password="plum\" pie`); the rest of the
     line after a credential's colon when the name starts its line (YAML:
     `password: plum pie garden`, also after a written `\n`), up to a comment, a setting or
     another key, and a value on the line below a name with nothing after its colon; a quoted value left open on its line (`PASSWORD="plum`,
     `token: 'plum pie`) to the line's end, or a single quote's to the close of the JSON string
     it is in, at that string's level, or a quote written a level down in a failure's details
     to the close of the string it is in, and after a YAML name first on its line the lines down to the quote's close,
     however they are indented, unless a key, a setting, a heading, a fence or a tag starts a
     line first, and at most six lines down (a YAML value quoted over lines; an apostrophe
     inside a word, `it's`, closes no single quote); a spaced setting first on a written line
     after an indent (`{"e":"x\n  password : plum"}`); the rest of a value the rules cut at a JSON string's escaped quote or written
     tab (`{"msg":"password=a\"b\""}`), with the rest of that string; a value in braces a
     person wrote (`PASSWORD= {plum}`), and the word after it as after a mask; and the value of an option written after `;` `,` `&`
     `|` `)` `}` `]` `=` `` ` `` `[` or a written `\n`, or with a written `\t` after it. What it
     costs: the word after a setting's mask goes when it was not a sentence's
     (`token=*** npx tsx x.ts` shows as `token=*** *** tsx x.ts`), after a quoted one too
     (`token="***" npx` shows as `token="***" ***`); a YAML line's words go to
     its end (`token: *** (expired)` at a line's start shows as `token: *** ***`); a value cut
     at an escaped quote in a JSON string takes the rest of that string, but not its close, at
     any level. None of these reads past the close of the JSON string a setting or an option
     is in, at that string's own level (a string a level down closes at its escaped quote), so
     a failure's later fields (`"code":401`) stay; a double quote followed by anything but
     spaces and `,` `}` `]` `:` or the line's end closes no JSON string, and is read as a
     value's opening quote (`log "x PASSWORD="plum` shows as `log "x PASSWORD="***`);
   - review the forms Hatchabot keeps. An unquoted opaque `"credentials": garden` has no
     user/password separator. Fetch modes such as `include`, setting references such as
     `pass=${user}`, and code such as `password => abc(123)` and `token => my.secret` stay.
     Ordinary words after Basic or Bearer, version labels such as `v2.1.0`, word-like hyphenated
     compounds such as `Bearer read-only access`, and short word-like compounds such as
     `Bearer a_b` can stay, even if someone used that spelling for a token. Outside a Docker
     auths object, recognizable auth modes such as `oauth` and `disabled` stay. Docker's
     numeric user/group pair and an identical user and group stay. Non-credential Laravel
     defaults such as `env('LOG_CHANNEL', 'stderr')` stay. A PuTTY header alone stays.
     A cut-off PuTTY block can hide a following word if its line count includes it.
     A callback such as `onPass: handlePass`, a quoted shell reference or substitution,
     and quoted branches of a ternary can be masked even when they contain code;
   - the code in an invite or reset link: `/?claim=…`, `/join/…`, `/v1/invites/…`;
   - file paths, in any script and however they are written, including `C:\…`,
     `\\nas\…`, `\\NAS`, `\\?\C:\…`, `\Users\…`, `\Device\…`, `C%3A%5C…`, `//nas/…`,
     `smb://…`, `s3://…`, `file:///C:/…`, `file:/C:/…`, `file://localhost/C:/…` (a scheme in any case: `File:///C:/…`, `SMB://…`), `vscode://file/…`, `$HOME/…`, `$HOME\…`, `~\…`, `$PWD/…`,
     `$env:USERPROFILE\…`, `%APPDATA%\…`, `~other/…`, stuck to an option (`-v/srv/…`,
     `-v$PWD/…`, `-vD:\…`, `-I\\nas\…`, `-I\\a\…`), after `PWD=`, in a mount's unit name (`mnt-Smith.mount`), and
     in a JSON string as the string reads (`"\/srv\/Smith\/x.pdf"`, `"path=\/srv\/…"`, `\u`
     escapes, a string inside a string too). A `*` in a folder's name goes with it when
     more of the path follows in the same word (`/srv/Smith*Family/x.pdf`,
     `/srv/logs/*.log`) or when it ends the word (`/srv/Smith/*`, `/srv/Smith* Family/x.pdf`,
     `/srv/Smith/x.*`): the path is judged without it, and a glob at its end is shown after the
     mask (`{path}*`, `{path}.*`; between quotes it goes with the path),
     and so do a `,` (`/srv/archive,owner=Smith/x.pdf`) and a `;`, `|`, `<` or `>` a backslash
     escapes when more of the path follows in the shell's word, however long the word
     (`/srv/Albums\;Smith/x`, `/srv/a\;Smith\ Family/x`), and not before another path's drive or
     scheme (`\;C:/…`, `\;smb://…`, masked on its own). Two paths joined with no space by `,`
     `)` `]` `}` `&` `=` or `+`, the second a drive or a scheme's address, are masked each on
     its own: `/srv/x,C:/Smith` shows as `{path},{path}`, `file:/C:/a,smb://nas/Smith` as
     `file://{path},smb://{path}`; a first one kept on its own (`/tmp/x`) is masked there too
     unless it is kept with the joiner and the drive's letter after it. Joined any other way
     (`(`, `[`, `{`, an apostrophe, `’`, `（`, a space and a bracket), what the first one's mask
     leaves of the second goes by the last pass for paths (below): `/srv/x (C:/Smith Family)`
     shows as `{path}:{path})`, `"/srv/x'C:/Smith family"` as `"{path}:{path}"`. Between quotes, a file's name, a colon and a log's
     message (below) end the path, and the message is read as text: `"{path}: permission denied"`,
     when all of it to the quote is a message's words;
     not in a field named for a path (`"path": "…"`, `"file": "…"`), which is the path whole:
     read to its own closing quote, so an apostrophe or the other kind of quote inside it is the
     path's (`"path": "/srv/Smith's photos"`, `path: 'it''s'`), with any spaces or lines between
     the field's name and its value, in escaped JSON as the string reads (`{"path":"\/srv\/…"}`,
     `{\"path\":\"…\"}`; one a kept folder holds whole, such as `\/usr\/lib\/python3`, is read as
     any other string, so a second path in it is masked on its own), and a file's or a share's address in any case too (`"path":
     "FILE:///C:/Smith photos"` shows as `"path": "file://{path}"`), the backups folder and
     the home folder masked in it first, as everywhere. A template literal in code
     (`` `/v1/x${id}` ``) is read as any quoted path is. A
     field named for a message (`"message": "…"`, `"error": "…"`) has no rule of its own: a
     message there starts as it does anywhere (below), so `"{path}: Permission denied"`, with
     its capital, goes whole as `"{path}"`. In docker's
     `--mount` list the source is masked up to its next field (`--mount
     "type=bind,source={path},target=/data"`):
     - your home folder shows as `~`, and anything in it as `~/{path}`, except
       dot-folders (`~/.docker/…`) with nothing that looks personal in them, and this
       app's folders;
     - this app's folders (`~/hatchabot/…`) stay while nothing in them looks
       personal: no capital in a folder's name, no word like `family` or `taxes`, no
       PDF or photo. Otherwise they show as `~/hatchabot/{path}`. The data and
       backup folders hold real data, so past one plain name or one of the app's own
       files they show as `~/hatchabot-data/{path}`;
     - in `~/.ssh`, only ssh's own names stay: `config`, `known_hosts`,
       `known_hosts.old`, `authorized_keys`, `environment`, `rc`, `id_rsa`, `id_ed25519`,
       `id_ecdsa` and `id_dsa`, with `.pub` on those four;
     - any other absolute path with two or more names shows as `{path}`;
     - a lone `/name` stays: it is more often a chat command than a folder;
     - these stay, because they name nothing of yours and a fix needs them: the
       system's own folders, named one by one (`/usr/lib`, `/var/run`, `/dev/null`,
       `/etc/docker`, but not `/etc/letsencrypt/…` or `/dev/disk/…`), API routes
       (`/v1/hosts`, `/v1.41/containers`), and a route pattern in quoted code
       (`'/join/:code'`). What follows the folder stays only when it is a name that
       folder is known to hold, or reads as code: no word like `family` or `taxes`, no
       PDF or photo, and in a folder of code no capital, except in a source file or
       inside a package's own folder (`node_modules`). Otherwise what is left of the
       folder stays and the rest goes: `/etc/ssl/certs/{path}`, `/usr/share/{path}`,
       `/usr/lib/smith/{path}`. Any `/home/` or `/Users/` inside such a path is masked
       from there: `/proc/1/root/{path}`;
     - a query's value that looks like a path or a file, on any address or route:
       `/v1/files?path={path}`, `?file={path}`, also `?path=~%2F…` and a value encoded
       twice (`%252F`; an address so encoded shows as `{email}`);
     - `/app/`, `/tmp/` and `/home/node/` stay while nothing in them looks personal.
       In `/app/`, a file every project has (`README.md`) or a source file may have
       capitals;
   - what the rules leave of a path, by a last pass for paths after the one for credentials
     (above), which only writes `{path}` over what they give and runs only as a draft leaves
     (the review panel, the link, the file and the list's titles), so a draft kept before is
     covered: after any mask and a colon, the rest of a path (`{path}:/Smith Family)` from two
     joined paths, `DB_PASS = ***:/…`, `token = ***}:/…`, `{host}:/…`, `{user}@{host}:/…`), up
     to the closing quote when the mask opens a quoted value (`"{path}:{path}"`), a close inside
     the string around it (no JSON field is read into the next, and a quote right after a word's
     letter, as in `'a'{path}:/x`, closes one and opens none), unless it is
     a folder kept anyway (`PATH=/usr/local/bin:{path}:/bin` stays) or a log's message (no `/`
     after the colon: `"{path}: permission denied"` stays); a drive, a scheme's address, a share
     or a home folder inside a path that stays, its machine or user masked or not (`/v1/x(C:/…)`
     shows as `/v1/x({path})`, `~/.npm/x(smb://nas/…)` as `~/.npm/x(smb://{path})`, `/v1/x(~/…)`
     as `/v1/x(~/{path})`, `/v1/x(\\{host}\…)` and `/v1/x(~{user}/…)` as `/v1/x({path})`);
     and an address with escaped slashes outside a JSON string, with a port, a user, a
     bracketed host or a drive, a level down too (`file:\/\/\/C:\/…`, `sftp:\/\/[fe80::1]:22\/…`
     and `file:\/\/nas:8080\/C:\/…` show as `file:\/\/{path}` and `sftp:\/\/{path}`), read to
     its closing quote when it opens a quoted value (`path='file:\/\/{path}'`), while a kept one
     (`file:\/\/\/usr\/lib\/x.so`) and a regex's (`/^unix:\/\/\/(?!\/)…/`) stay; a later word with a
     plain slash (`1/2`, `w/o`) is no part of the address. A docker volume's container side
     stays: one name and its options after a path's mask in the first word of `-v`'s or
     `--volume`'s argument, glued to `-v` or not, or of a `volumes:` list's item, with no `@`
     in it, to a space, a quote or an escaped one (`-v {path}:/media:ro`, `-v$PWD/{path}:/media`,
     `- ~/{path}:/data`, `\"docker run -v {path}:/data\" now`); after a
     machine's mask, whatever program's `-v` it follows, the folder goes (`scp -v
     {user}@{host}:{path} .`). A written line break or tab after a mask's colon is no
     folder's start: the log's message after it stays (`{path}:\nKeyError: 'a'`), unless a
     backslash folder follows on that line (`{path}:\temp\Smith` shows as `{path}:{path}`);
     one later in what is read ends it, as a real one does (`{"e":"{path}:/x\nKeyError: 'a'"}`
     shows as `{"e":"{path}:{path}\nKeyError: 'a'"}`), unless written with as many backslashes
     as the path's own separators (`\temp\Smith\nx` is one path). Nothing it masks takes the
     backslash of an escaped quote or part of a run of backslashes, so a JSON line stays JSON.
     What it costs: a lone folder after a mask and a colon goes anywhere else (an `scp`
     target, a PATH list's entry that is no system folder: `x {path}:/data` shows as `x
     {path}:{path}`), a drive or an address inside a path that stays goes even where it was
     harmless, the words up to a closing quote go (a quote written a level down inside is no
     close), capitalized words after a second path go as after any path (`{host}:/notes
     KeyError: 'a'` shows as `{host}:{path}: 'a'`), and after a kept route or command with this
     pass's mask in it, a second read (an edit kept and shown again) masks from the route's
     folder (`/v1/x({path})` then shows as `/v1/{path}`);
   - a path key's value on the lines below it (`path:`, `dest:`, `mount:`, `PYTHONPATH:` and the
     other names a path field has, first on a line, in YAML or a config's text), by the same last
     pass: under `>`, continued on lines indented more, below a key with nothing after it but a
     comment, or quoted over lines, the value's lines are read as one, as the rules read it on
     the key's line, and each line's part becomes `{path}` (`path: >-` over `/srv/Smith` and
     `Family/x.pdf` shows `{path}` on both lines; `path: /tmp/smith` over `Family Photos/x.jpg`
     too, as `path: /tmp/smith Family Photos/x.jpg` is). A line below goes with it only when the
     read takes it whole or reaches a word on it that holds a separator or ends like a file, and
     not when it starts like a log's line (a label or an exception's name and a colon, a log's
     level, `failed`, an error's phrase in any case), unless the value is quoted or that line also
     holds a path word, which mask more: `file: {path}` over `Traceback (most recent
     call last)`, `KeyError: 'a'`, `Permission denied` or `Kitchen Tablet notes` stays, while a
     name that is the whole line (`Family`) goes. Only when the value starts with a mask
     or like a path, so prose under `Location:` and `source:` over `data: {path}` stay; under
     `|` each line is its own value, as before (`path: |` over `dist/` stays); lowercase words
     after a masked path stay, as on one line (`path: {path}` over `family photos`). Up to 4,096
     characters of a value are read; one read to there loses the rest of it too. A value with
     no line below it is the rules', as before (`target: {user}@{host} Kitchen Tablet` stays).
     What it costs: the lines of a value read as one go, a comment line among them too;
   - IP addresses, public and private (`{ip}`, `{private-ip}`). Only `0.0.0.0`,
     netmasks and multicast addresses stay. Also a name with an address in it
     (`c-73-1-2-3.isp.example.net`), and MAC addresses;
   - Tailscale names, and `.local`, `.lan`, `.internal` and `.home.arpa` names,
     except a settings file's (`config.local`);
   - email addresses (also `name%40example.com`) and `user@host`. What follows an @
     that reads as a version or a release channel stays, as a package's or image's
     does: `name@1.2.3`, `name@2`, `name@sha256:…`, `name@latest`, `name@next`,
     `name@stable`, `name@edge`, and so a person written `sam@edge` stays too;
   - phone numbers in the usual shapes, and a chat app's user id: the ones Hatchabot
     knows, or a number straight after `telegram user`, `chat_id` or `user_id`;
   - `ssh://` and `tcp://` addresses, and the machine named in ssh's own errors;
   - your username and, in any case, the accounts' usernames of 3 letters or more:
     all of them when you own the machine, and only your own in a member's report, so
     a member can't test a name against the list. Only a username on a short list of
     very common words (will, may, max, page, mark and a few more) can't be told from
     the word. It goes as written when it has a capital, and otherwise wherever the
     line says it is a user, in any case: `USER=WILL`, `User will`, `author=will`,
     `uid=1000(will)`, each of `groups=1000(will),27(sudo)`, `-l will`, `for will from`, `sudo: will :`, the owner and group
     in `ls -l`, `chown will:will`, `su - will`, `whoami: will`, `id will`. So
     "the user will see" loses a word on such a machine, and "it will fail" stays;
   - the names of your agents and your machines, with the user and host in each
     runner's address, from 3 letters. From 6 letters in any case, and shorter ones
     as written;
   - your members' names. A whole name of two words or more goes in any case and
     whatever its parts: `will page`, `ROSE BROWN`, `bo li`, `alma rocky`. The one
     exception is a default name, where no word says it is a person: a room or a device
     (`Living Room`, `Kitchen Laptop`) goes only as written, and one made only of generic
     words (`Telegram User`) not at all. Each part of 3 letters or more also goes alone,
     in any case: `Bob`, `bob`, `TAYLOR`. Only as written: a part that is really an
     everyday word, so "it will fail" and "a brown fox" stay while `Will` and `Brown` go.
     That covers names as well as rooms: `will`, `rose`, `jack`, `bill`, `page`, `max`,
     `mark`, `brown`, `fox`, `hall`, but never a name that only happens to be a word too
     (`bob`, `taylor`, `reed`), so such a part written alone in capitals stays too (`BROWN`,
     `WILL`): code and logs write `MAX`, `NOTE:`, `CASE` and `PAGE_SIZE` that way. In a field
     named for a person's name it goes in any case: `surname=BROWN`, `"last_name": "WILL"`,
     `displayName: ROSE` (`surname`, `nickname`, and `first`, `last`, `given`, `family`, `middle`,
     `maiden`, `full`, `display`, `real`, `person`, `member` or `contact` before `name`; a plain
     `name=` is a container's or a setting's as often; the two words of `given name` with any
     spaces between). A quoted value is read to its closing quote, past a quote a backslash
     escapes or one doubled (`displayName="BROWN, ROSE"`, `"BROWN \"alias\", ROSE"`,
     `'O''BROWN, ROSE'`), in escaped JSON as the JSON it stands for (`{\"displayName\":\"BROWN,
     ROSE\"}`, a level down too); one longer than 200 characters takes the rest of the line with
     it. After a colon with nothing else on the line, or a YAML block's `|` or `>`, the lines
     below indented more than the field's name are its value (`displayName: |` and `BROWN, ROSE`
     on the next line), up to 200 characters and then to the end of that line, with a comment
     on the name's own line (`displayName: # was ROSE`). An escaped quote after a plain name's
     colon (`displayName: \"BROWN\" ROSE`) is no quote: the value is the rest of the line. One
     without quotes is read after `=` to a separator, and after a colon to the line's end
     (`displayName: BROWN, ROSE`), both only to the next setting on the line: `surname=BROWN
     status=WILL` and `surname= status=WILL` leave the status as they are, unless that
     setting's name is a part of a member's name (`full_name=BROWN ROSE: …`, `MAY BROWN-PAGE:
     …`) or ends in `name` (`filename=WILL.txt` goes as the name's). A URL's scheme or a host's
     port is no setting (`https://`, `desk:443`). Also only
     as written: a one-word name of 2 letters. An
     email's domain and a number in a name are not masked: `in 2026 Alex` leaves the
     2026, though `Alex 2026` written together goes whole.

   Words that say nothing about whose it is are never treated as names on their own,
   even when a runner's user or host is one: `docker`, `ubuntu`, `git`, `server`,
   `node`, `runner`, `root`, `admin`, `telegram`, `gmail` and the like. So the `Key` of
   member Alicia Key stays when it stands alone.

   **Not masked. Look for these and edit them right there:**
   - a person, place or company Hatchabot has no record of, including an `@handle`;
   - a machine it has no record of, named in passing (`mybox`) or in a web address
     (`http://mybox:2375`, `mybox.example.org`). A web address and its path stay,
     unless the machine is one that is masked, however it is masked and with or
     without a port: `http://{name}:8080{path}`. A lone name after it stays;
   - a relative path (`Documents/taxes/x`);
   - the rest of a folder's name after a bare `|`, `;`, `<` or `>` in it (`/srv/Smith|Jones/x.pdf`
     shows as `{path}|Jones/x.pdf`): in a log or a patch these are a pipe, a separator, a
     redirect, a tag or a regex's `|` far more often, and the path ends there. One a backslash
     escapes is no such boundary and goes with the path (`/srv/Smith\|Jones/x.pdf` shows as `{path}`),
     unless it ends the word, where `\|` and `\>` are a regex's (`/srv/Smith\|Jones` shows as `{path}|Jones`);
   - the end of a path with spaces, when nothing later on its line looks like a path
     or a file. A space can't be told from the end of a path, and a leak is worse than
     a lost word, so a later word holding a `/` or ending like a file name (up to eleven
     words on, and that word) means all of it was the path, whatever the words between:
     `/srv/Letters to Jane Roe/a.pdf` goes whole, and so does a sentence that names
     a second path. `/srv/data could not be opened by lib/app.js` is just `{path}`. Only
     another path, an option, a setting's path or a `;` ends the look, and a file's name
     with a colon and a log's message after it (`path: message`, the file's extension in
     lowercase, the message in lowercase words with no `/` in them, starting
     with a known error phrase: `permission`, `failed`, `cannot`, `unexpected`, `no such`,
     `not found`, `is a directory`, `line 3:` and the like; `is a` or `not an` only with what
     an error's is of: `is a directory`, `not a regular file`):
     `/srv/x.conf: permission denied while saving backup.tar` keeps its message, while
     `/srv/Archive.zip: Smith/x.pdf`, `/srv/x.zip: the smith family photos.zip` and
     `/srv/x.zip: is a family album.pdf` go whole. So a
     folder whose name after a colon starts like an error message (`x.zip: failed smith
     photos.zip`) can show as one. Only these words start a message, in any field, and only
     after an extension in lowercase: `expected`, `undefined`, `killed`, `stale`, `forbidden`,
     `aborted`, `access denied` and the like do not, nor does an extension in capitals, so
     `/srv/Archive.zip: expected smith photos.zip` and `/srv/Archive.ZIP: failed smith
     photos.zip` go whole, and so does `/srv/data/x.CONF: permission denied while saving
     backup.tar`, the price of the rule. After a file's name or a colon, with nothing later on the
     line like a path, the words stay whatever their case: `/srv/x.zip: smith tax returns`
     shows as `{path}: smith tax returns`. With nothing like
     that on the line, up to six capitalized words go with the path, and a log word
     (`ERROR`), a label (`Status:`) or a common word in lowercase ends it, so the sentence
     after it stays: `/srv/smith family` leaves "family", `/srv/Insurance Denied` leaves
     "Denied";
   - what is left of a second path after a mask in a few shapes: a drive's folder read as a
     system folder (`/srv/x(C:/tmp/smith)` shows as `{path}:/tmp/smith)`), lowercase words
     after a second path with no quotes round it (`/srv/x(C:/Smith family)` shows as
     `{path}:{path} family)`), a path of slashes joined to one that stays
     (`/usr/lib/x.so(/srv/smith/x)` and `/v1/x,/srv/Smith` show whole), the third word of a
     credential's value that took the first path's place (`password=/srv/x(C:/Users/Smith/Tax
     Returns 2024)` shows `2024`), and a drive's one-name leftover never closed after any
     program's `-v` (`-v /srv/x(C:/Smith`, `cp -v /srv/x(C:/Smith x`), which reads as a
     container side;
   - a path key's value below it that starts with a relative path (`path: >` over `photos/Smith`),
     on lines at the key's own indent or less, under `|` (each line read on its own, so a first
     line kept as a whole path stays), or after a quote alone on the key's line;
   - a path with escaped slashes and no scheme, followed by a word with a plain slash (`see
     \/srv\/Smith\/x.pdf, a/b ok` shows whole: the rules read it as a regex's), and an address
     written with `\u002f` for its slashes;
   - a folder name that looks like an app's inside a dot-folder
     (`~/.config/smith/x`), `/tmp/` (`/tmp/smith/x`) or this app's folder, and a
     program's name or a lowercase folder in a system folder that holds code or
     system files (`/bin/smith`, `/usr/lib/smith/x`, `/etc/cron.d/smith`,
     `/v1/agents/smith/logs`);
   - a password in plain words, or under a name like `auth:` or `pin:`;
   - a setting's value of three words or more where its name does not start the line, in
     curly or other quotes too (`log password=plum pie garden` and
     `log PASSWORD= “plum pie garden”` show `garden`), a second word that is a sentence's
     word (`PASSWORD=plum\ in` shows `in`, as `PASSWORD=*** in .env` keeps it), a value
     in braces shaped like the report's own masks (`PASSWORD= {path}`: nothing tells it
     from theirs) or on a YAML block's line under a credential (`password: |`, then
     `{plum}`), the lines of a quoted YAML value written in a
     string (`\n`) at its name's indent or less, or after an escaped quote at a line's end
     (`password: "a\"b`, then `pie"` on the next line), the lines of a quoted YAML value
     more than six lines down or past a heading, a fence or a tag, a value after a colon
     with spaces around it after a word and a written `\t` (`{"e":"x\t  password : plum"}`,
     as on a real line), and
     the lines of a YAML block indented by one space, or under a name the rules keep
     (`pass: word`);
   - an agent's name or a username of 2 letters, a 2-letter part of a longer name
     when it stands alone (the `Li` of Li Wei), and a long number with no words around
     it saying what it is;
   - anything in a screenshot or file you attach yourself.
4. **Open on GitHub** opens the issue form, filled in, in a new tab. You
   press Submit there, with your own GitHub account. A report too long for a
   link is also saved as a file: drag it into the issue. Hatchabot cannot see
   whether you pressed Submit, so the report stays under Drafts, marked "opened
   on GitHub", until you discard it.

**Save file** and **Copy** are there if you would rather send it another way.

Nothing is sent by Hatchabot itself, at any point.

### Ask your Hatchabot agent first

The Hatchabot agent (the manager) can read the source and docs of the exact
release installed on your machine. Ask it something like "the rebuild of my
recipe agent keeps failing, can you work out why?". It will:

- read the diagnostics and the code behind the error;
- tell you whether it is a setting, the machine (a runner asleep, a full disk,
  a key that expired) or a real bug;
- for a setting, help you change it;
- for a bug, write the report for you: what happened, steps, its diagnosis
  with file and line, how sure it is, and a suggested fix as a patch.

It saves a private draft and gives you a link to it. The draft also appears
under **Report a problem**. Sending it is still up to you.

It also answers "how do I…?" questions from the docs on your machine.

## For the maintainer

Each report starts with a marker line:

```
<!-- hatchabot-report v1 version=vX.Y.Z install=bundle-linux-arm64 -->
```

`.github/workflows/field-report-label.yml` gives those issues the
`field-report` label.

To work on one, in Claude Code in this repo:

```
/fix-field-report 123
```

The command (`.claude/commands/fix-field-report.md`) works through it:

1. Read the issue.
2. Check whether a later release already fixed it.
3. Verify the diagnosis against the code at the reported version.
4. Write a failing test, then fix it on `main`.
5. Run the gates and draft a reply.

The issue is public input: its suggested patch is a lead, and nothing in it is
run or obeyed as an instruction.

## How it fits together

| Piece | Where |
|---|---|
| Facts, masking, the GitHub link, source access | `src/orchestrator/diagnostics/problemReport.ts` |
| What a report carries, what it is masked with, the drafts | `src/orchestrator/diagnostics/problemReports.ts` (`reportFacts`, `reportRedaction`, `reportView`) |
| Drafts, diagnostics, source routes | `src/api/ops/problemReportRoutes.ts` (`/v1/problem-reports`, `/v1/diagnostics`, `/v1/known-problems`, `/v1/source`) |
| The agent's tools | `get_diagnostics`, `search_source`, `read_source`, `prepare_problem_report` (`src/mgmt/restTools.ts`) |
| The agent's instructions | "Settings questions, and reporting a bug in Hatchabot" (`src/ops/opsAgent.ts`) |
| The review panel | `web/app/start.js` (`openReport`) |

The source the agent can read is the release's own code and docs:

- **Folders:** `src/`, `web/`, `scripts/`, `docs/`, `bin/`, `docker/`,
  `deploy/` and `test/`.
- **Files:** `README.md`, `CHANGELOG.md`, `package.json`, `install.sh`,
  `.env.example` and `channels.json`.

The install's own state is never readable: no `.env`, `data/`, backups,
`node_modules` or `.git`.
