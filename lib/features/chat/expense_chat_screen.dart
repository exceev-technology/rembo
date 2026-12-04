import 'dart:async';
import 'dart:convert';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/data/app_state.dart';
import '../../core/data/chat_history.dart';
import '../../core/widgets/rembo_widgets.dart';
import '../expenses/expense_form_screen.dart';

class ExpenseChatScreen extends StatefulWidget {
  const ExpenseChatScreen({super.key, this.panel = false});

  final bool panel;

  @override
  State<ExpenseChatScreen> createState() => _ExpenseChatScreenState();
}

class _ExpenseChatScreenState extends State<ExpenseChatScreen> {
  final _input = TextEditingController();
  final _scroll = ScrollController();
  ChatHistory? _history;
  String? _account;
  static const _historyWindow = 8;
  static const _player = MethodChannel('rembo/chat_audio');
  bool _played = false;
  String? _error;

  static const _audioTypes = {
    'ogg': 'audio/ogg',
    'opus': 'audio/ogg',
    'mp3': 'audio/mpeg',
    'wav': 'audio/wav',
    'webm': 'audio/webm',
    'm4a': 'audio/mp4',
    'mp4': 'audio/mp4',
    'flac': 'audio/flac',
  };

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.of(context);
    final account = state.chatAccount;
    if (_history == state.chat && _account == account) return;
    _history?.removeListener(_changed);
    _history = state.chat..addListener(_changed);
    _account = account;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && account != null && state.chatAccount == account) {
        unawaited(
          state.chat.open(account, persist: !state.isDemo).then((_) {
            if (mounted && state.chatAccount == account) _scrollToLatest();
          }),
        );
      }
    });
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  void _scrollToLatest() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _scroll.hasClients) {
        _scroll.jumpTo(_scroll.position.minScrollExtent);
      }
    });
  }

  @override
  void dispose() {
    _history?.removeListener(_changed);
    if (_played) unawaited(_stopPlayback());
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  Future<void> _play(String voice) async {
    try {
      _played = true;
      await _player.invokeMethod<void>('play', base64Decode(voice));
    } catch (_) {
      if (mounted) {
        showRemboSnackBar(context, tr('Impossible de lire la réponse vocale.'));
      }
    }
  }

  Future<void> _stopPlayback() async {
    try {
      await _player.invokeMethod<void>('stop');
    } catch (_) {
      // Playback may have ended when the screen closed.
    }
  }

  Future<void> _send({bool audio = false}) async {
    final message = _input.text.trim();
    final state = AppScope.read(context);
    final history = state.chat;
    final thread = history.active;
    final account = state.chatAccount;
    if (!history.ready ||
        thread == null ||
        thread.busy ||
        !history.belongsTo(account) ||
        (!audio && message.isEmpty)) {
      return;
    }
    final language = Localizations.localeOf(context).languageCode;
    setState(() => _error = null);
    history.begin(thread);
    try {
      final turns = thread.turns;
      final request = <String, Object?>{
        'history': turns
            .skip(
              turns.length > _historyWindow ? turns.length - _historyWindow : 0,
            )
            .toList(),
        'draft': thread.draft,
        'language': language,
      };
      if (audio) {
        final file = await FilePicker.pickFile(
          type: FileType.custom,
          allowedExtensions: _audioTypes.keys.toList(),
        );
        if (file == null) return;
        final mime = _audioTypes[file.extension?.toLowerCase()];
        final length = await file.length();
        if (mime == null || length == null || length > 5 * 1024 * 1024) {
          throw const RemboException('Choisissez un audio de moins de 5 Mo.');
        }
        request['audio'] = base64Encode(await file.readAsBytes());
        request['mime'] = mime;
      } else {
        request['message'] = message;
      }
      if (state.chatAccount != account) return;
      final reply = await state.expenseChat(request);
      if (state.chatAccount != account) return;
      String answer = reply['reply'] as String? ?? '';
      if (reply['lookup'] case final Map<String, dynamic> lookup) {
        await state.refresh();
        if (state.chatAccount != account) return;
        final facts = state.loadError == null
            ? _lookup(state, lookup)
            : tr('Impossible de charger les données de REMBO.');
        answer = [if (answer.trim().isNotEmpty) answer, facts].join('\n\n');
      }
      history.append(
        thread,
        message: reply['message'] as String? ?? message,
        reply: answer,
        draft: reply['draft'] as Map<String, dynamic>?,
        voice: reply['voice'] as String?,
      );
      if (mounted && identical(history.active, thread)) {
        if (!audio && _input.text.trim() == message) _input.clear();
        _scrollToLatest();
      }
    } on RemboException catch (error) {
      if (mounted && identical(history.active, thread)) {
        setState(() => _error = tr(error.message));
      }
    } catch (_) {
      if (mounted && identical(history.active, thread)) {
        setState(() => _error = tr('Assistant indisponible'));
      }
    } finally {
      history.end(thread);
    }
  }

  String _lookup(AppState state, Map<String, dynamic> lookup) {
    final query = (lookup['query'] as String? ?? '').trim().toLowerCase();
    if (lookup['kind'] == 'policy') {
      final policy = state.companyPolicy;
      final rules = state.policies.where(
        (rule) => query.isEmpty || rule.category.toLowerCase().contains(query),
      );
      return [
        tr('Délai de déclaration : {days} jours', {
          'days': policy.deadlineDays,
        }),
        tr(
          policy.projectRequired
              ? 'Projet ou client obligatoire'
              : 'Projet ou client facultatif',
        ),
        for (final rule in rules)
          '• ${tr(rule.category)} : ${formatMad(rule.limitCents)} · '
              '${tr(rule.receiptRequired ? 'Justificatif requis' : 'Justificatif facultatif')}',
        if (query.isNotEmpty && rules.isEmpty)
          tr('Aucune règle trouvée pour cette catégorie.'),
      ].join('\n');
    }
    if (lookup['kind'] == 'status') {
      final own = [...state.mine]
        ..sort((a, b) => b.createdAt.compareTo(a.createdAt));
      final matches = own
          .where(
            (e) =>
                query.isEmpty ||
                e.title.toLowerCase().contains(query) ||
                e.category.toLowerCase().contains(query),
          )
          .take(5);
      return matches.isEmpty
          ? tr('Aucune dépense personnelle ne correspond.')
          : matches
                .map(
                  (e) =>
                      '• ${e.title} : ${formatDayShort(e.date ?? e.createdAt)} · '
                      '${formatMad(e.amountCents)} · ${e.status.label}',
                )
                .join('\n');
    }
    return tr('Assistant indisponible');
  }

  void _review(AppState state) {
    final data = state.chat.active?.draft;
    final user = state.user;
    if (user == null || data == null || !state.canDeclare) return;
    ExpenseFormScreen.open(
      context,
      initialDraft: Expense(
        id: data['id'] as String? ?? '',
        employeeId: user.id,
        employeeName: user.fullName,
        supplier: data['supplier'] as String? ?? '',
        amountCents: (data['amountCents'] as num?)?.toInt() ?? 0,
        category: data['category'] as String? ?? '',
        project: data['project'] as String? ?? '',
        reason: data['reason'] as String? ?? '',
        createdAt: DateTime.now(),
      ),
    );
  }

  void _switchThread(VoidCallback switchThread) {
    FocusScope.of(context).unfocus();
    _input.clear();
    setState(() => _error = null);
    switchThread();
    _scrollToLatest();
  }

  Future<void> _confirmDelete(ChatHistory history, ChatThread thread) async {
    final account = _account;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(tr('Supprimer cette conversation ?')),
        content: Text(tr('Cette action est définitive.')),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: Text(tr('Annuler')),
          ),
          TextButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: Text(tr('Supprimer')),
          ),
        ],
      ),
    );
    if (!mounted ||
        confirmed != true ||
        account != _account ||
        !history.belongsTo(account) ||
        !history.threads.contains(thread)) {
      return;
    }
    if (identical(history.active, thread)) {
      if (_played) unawaited(_stopPlayback());
      _switchThread(() => history.remove(thread));
    } else {
      history.remove(thread);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final history = state.chat;
    final thread = history.active;
    final sameAccount = history.belongsTo(state.chatAccount);
    final List<Map<String, String>> turns = sameAccount && history.ready
        ? thread?.turns ?? const []
        : const [];
    final busy = thread?.busy ?? false;
    final ready = sameAccount && history.ready;
    final canSend = ready && !busy;
    return Scaffold(
      backgroundColor: RemboColors.background,
      appBar: AppBar(
        backgroundColor: RemboColors.card,
        title: Row(
          children: [
            Container(
              width: 34,
              height: 34,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: RemboColors.surface,
                borderRadius: BorderRadius.circular(12),
              ),
              child: const Icon(
                Icons.chat_bubble_outline_rounded,
                color: RemboColors.indigo,
                size: 18,
              ),
            ),
            const SizedBox(width: 10),
            const Text('REMBO', style: RemboText.title),
          ],
        ),
        shape: const Border(bottom: BorderSide(color: RemboColors.border)),
        automaticallyImplyLeading: !widget.panel,
        scrolledUnderElevation: 0,
        actions: [
          PopupMenuButton<({ChatThread thread, bool delete})>(
            tooltip: tr('Historique des conversations'),
            icon: const Icon(Icons.history_rounded),
            enabled: sameAccount && history.threads.isNotEmpty,
            onSelected: (action) {
              if (action.delete) {
                unawaited(_confirmDelete(history, action.thread));
              } else {
                _switchThread(() => history.select(action.thread));
              }
            },
            itemBuilder: (_) => [
              for (final item in history.threads)
                PopupMenuItem(
                  value: (thread: item, delete: false),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          item.title ?? tr('Nouvelle conversation'),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: identical(item, thread)
                              ? const TextStyle(fontWeight: FontWeight.bold)
                              : null,
                        ),
                      ),
                      Builder(
                        builder: (menuContext) => IconButton(
                          tooltip: tr('Supprimer la conversation'),
                          icon: const Icon(Icons.delete_outline_rounded),
                          onPressed: () =>
                              Navigator.of(menuContext)
                                  .pop((thread: item, delete: true)),
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ),
          IconButton(
            tooltip: tr('Nouvelle conversation'),
            icon: const Icon(Icons.edit_square, size: 22),
            onPressed: !sameAccount || !history.ready || turns.isEmpty
                ? null
                : () => _switchThread(history.start),
          ),
          if (widget.panel)
            IconButton(
              tooltip: tr('Fermer le chat'),
              icon: const Icon(Icons.close_rounded),
              onPressed: () => Navigator.of(context).pop(),
            ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: Column(
          children: [
            Expanded(
              child: DecoratedBox(
                decoration: const BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: [Color(0xFFF3F0FF), RemboColors.background],
                  ),
                ),
                child: ListView.separated(
                  controller: _scroll,
                  reverse: turns.isNotEmpty,
                  keyboardDismissBehavior:
                      ScrollViewKeyboardDismissBehavior.onDrag,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 14,
                  ),
                  itemCount: turns.isEmpty ? 1 : turns.length,
                  separatorBuilder: (_, _) => const SizedBox(height: 12),
                  itemBuilder: (context, index) {
                    if (turns.isEmpty) {
                      return _ChatWelcome(
                        onPrompt: canSend
                            ? (prompt) {
                                _input.text = prompt;
                                unawaited(_send());
                              }
                            : null,
                      );
                    }
                    final turnIndex = turns.length - 1 - index;
                    final turn = turns[turnIndex];
                    final voice = thread?.voices[turnIndex];
                    return _MessageBubble(
                      person: turn['author'] == 'person',
                      body: turn['body']!,
                      onPlay: voice == null ? null : () => _play(voice),
                    );
                  },
                ),
              ),
            ),
            if (sameAccount && (history.storageFailed || _error != null))
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Text(
                  _error ??
                      tr(
                        'L’historique ne peut pas être enregistré sur cet appareil.',
                      ),
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
            if (busy || !history.ready) const LinearProgressIndicator(),
            if (sameAccount && thread?.draft != null && state.canDeclare)
              Container(
                width: double.infinity,
                margin: const EdgeInsets.fromLTRB(16, 0, 16, 6),
                decoration: BoxDecoration(
                  color: RemboColors.surface,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: TextButton.icon(
                  onPressed: busy ? null : () => _review(state),
                  icon: const Icon(Icons.edit_note_rounded),
                  label: Text(tr('Vérifier la dépense')),
                ),
              ),
            _ChatComposer(
              controller: _input,
              enabled: ready,
              onAttach: canSend ? () => _send(audio: true) : null,
              onSend: canSend ? () => _send() : null,
            ),
          ],
        ),
      ),
    );
  }
}

class _ChatComposer extends StatelessWidget {
  const _ChatComposer({
    required this.controller,
    required this.enabled,
    this.onAttach,
    this.onSend,
  });

  final TextEditingController controller;
  final bool enabled;
  final VoidCallback? onAttach;
  final VoidCallback? onSend;

  @override
  Widget build(BuildContext context) {
    final outline = OutlineInputBorder(
      borderRadius: BorderRadius.circular(20),
      borderSide: const BorderSide(color: RemboColors.border),
    );
    return DecoratedBox(
      decoration: const BoxDecoration(
        color: RemboColors.card,
        border: Border(top: BorderSide(color: RemboColors.border)),
      ),
      child: Padding(
        padding: const EdgeInsetsDirectional.fromSTEB(8, 7, 12, 7),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            IconButton(
              onPressed: onAttach,
              tooltip: tr('Joindre un audio'),
              icon: const Icon(Icons.attach_file_rounded, size: 21),
              color: RemboColors.muted,
            ),
            Expanded(
              child: TextField(
                controller: controller,
                enabled: enabled,
                style: RemboText.body,
                maxLines: 3,
                minLines: 1,
                decoration: InputDecoration(
                  hintText: tr('Votre message'),
                  hintStyle: RemboText.body.copyWith(color: RemboColors.muted),
                  fillColor: RemboColors.background,
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 13,
                  ),
                  border: outline,
                  enabledBorder: outline,
                  focusedBorder: outline.copyWith(
                    borderSide: const BorderSide(
                      color: RemboColors.indigo,
                      width: 1.4,
                    ),
                  ),
                ),
              ),
            ),
            const SizedBox(width: 8),
            ValueListenableBuilder<TextEditingValue>(
              valueListenable: controller,
              builder: (context, value, _) => IconButton.filled(
                onPressed: value.text.trim().isEmpty ? null : onSend,
                tooltip: tr('Envoyer'),
                icon: const Icon(Icons.arrow_upward_rounded, size: 21),
                style: IconButton.styleFrom(
                  backgroundColor: RemboColors.indigo,
                  foregroundColor: Colors.white,
                  disabledBackgroundColor: RemboColors.surface,
                  disabledForegroundColor: RemboColors.muted,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _ChatWelcome extends StatelessWidget {
  const _ChatWelcome({required this.onPrompt});
  final ValueChanged<String>? onPrompt;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 12),
    child: Column(
      children: [
        Image.asset(
          'assets/images/art_chat_welcome.webp',
          key: const ValueKey('rembo-chat-welcome-art'),
          height: 154,
          width: 200,
          fit: BoxFit.contain,
          excludeFromSemantics: true,
        ),
        const SizedBox(height: 14),
        Text(
          tr('Comment puis-je vous aider ?'),
          style: RemboText.title,
          textAlign: TextAlign.center,
        ),
        const SizedBox(height: 6),
        Text(
          tr(
            'Décrivez une dépense ou posez une question sur vos remboursements.',
          ),
          style: RemboText.body,
          textAlign: TextAlign.center,
        ),
        const SizedBox(height: 12),
        Wrap(
          alignment: WrapAlignment.center,
          spacing: 8,
          runSpacing: 8,
          children: [
            for (final (label, prompt, icon) in [
              (
                tr('Délai de déclaration'),
                tr('Quel est le délai de déclaration ?'),
                Icons.calendar_today_outlined,
              ),
              (
                tr('Mes dépenses'),
                tr('Où en sont mes dépenses ?'),
                Icons.layers_outlined,
              ),
            ])
              ActionChip(
                avatar: Icon(icon, size: 17, color: RemboColors.indigo),
                side: BorderSide.none,
                backgroundColor: RemboColors.surface,
                label: Text(label, style: RemboText.caption),
                onPressed: onPrompt == null ? null : () => onPrompt!(prompt),
              ),
          ],
        ),
      ],
    ),
  );
}

class _MessageBubble extends StatelessWidget {
  const _MessageBubble({
    required this.person,
    required this.body,
    required this.onPlay,
  });

  final bool person;
  final String body;
  final VoidCallback? onPlay;

  @override
  Widget build(BuildContext context) => Align(
    alignment: person
        ? AlignmentDirectional.centerEnd
        : AlignmentDirectional.centerStart,
    child: FractionallySizedBox(
      widthFactor: person ? .82 : .93,
      alignment: person
          ? AlignmentDirectional.centerEnd
          : AlignmentDirectional.centerStart,
      child: Align(
        alignment: person
            ? AlignmentDirectional.centerEnd
            : AlignmentDirectional.centerStart,
        child: DecoratedBox(
          decoration: BoxDecoration(
            color: person ? RemboColors.indigo : RemboColors.card,
            boxShadow: person ? null : RemboElevation.card,
            border: person ? null : Border.all(color: RemboColors.border),
            borderRadius: BorderRadiusDirectional.only(
              topStart: const Radius.circular(18),
              topEnd: const Radius.circular(18),
              bottomStart: Radius.circular(person ? 18 : 5),
              bottomEnd: Radius.circular(person ? 5 : 18),
            ),
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                if (person)
                  Text(
                    body,
                    style: RemboText.body.copyWith(color: Colors.white),
                  )
                else
                  _ReplyContent(body),
                if (onPlay != null)
                  TextButton.icon(
                    onPressed: onPlay,
                    icon: const Icon(Icons.play_arrow_rounded),
                    label: Text(tr('Écouter la réponse')),
                  ),
              ],
            ),
          ),
        ),
      ),
    ),
  );
}

/// Renders the small set of formatting REMBO and the model use in replies.
/// Any other syntax stays plain text, including model-provided links.
class _ReplyContent extends StatelessWidget {
  const _ReplyContent(this.body);

  final String body;
  static final _bullet = RegExp(r'^(?:[•*–-]|\d{1,2}[.)])\s+');
  static final _heading = RegExp(r'^#{1,3}\s+');
  static final _bold = RegExp(r'\*\*([^*\n]+)\*\*');

  List<InlineSpan> _styled(String text) {
    final parts = <InlineSpan>[];
    var cursor = 0;
    for (final match in _bold.allMatches(text)) {
      if (match.start > cursor) {
        parts.add(TextSpan(text: text.substring(cursor, match.start)));
      }
      parts.add(
        TextSpan(
          text: match.group(1),
          style: const TextStyle(fontWeight: FontWeight.w600),
        ),
      );
      cursor = match.end;
    }
    if (cursor < text.length) parts.add(TextSpan(text: text.substring(cursor)));
    return parts;
  }

  Widget _line(String line) {
    final marker = _bullet.firstMatch(line);
    if (marker == null) {
      final heading = _heading.firstMatch(line);
      final text = heading == null ? line : line.substring(heading.end);
      final style = heading == null ? RemboText.body : RemboText.subtitle;
      if (!_bold.hasMatch(text)) return Text(text, style: style);
      return Text.rich(TextSpan(children: _styled(text)), style: style);
    }

    final detail = line.substring(marker.end);
    final colon = detail.indexOf(':');
    final labeled =
        colon > 0 && colon <= 32 && !_bold.hasMatch(detail.substring(0, colon));
    final spans = labeled
        ? [
            TextSpan(
              text: detail.substring(0, colon + 1),
              style: const TextStyle(fontWeight: FontWeight.w600),
            ),
            ..._styled(detail.substring(colon + 1)),
          ]
        : _styled(detail);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        key: const ValueKey('chat-reply-list-row'),
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const ExcludeSemantics(
            child: Text('•', style: TextStyle(color: RemboColors.indigo)),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text.rich(TextSpan(children: spans), style: RemboText.body),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    mainAxisSize: MainAxisSize.min,
    children: [
      for (final line in body.trim().split('\n'))
        if (line.trim().isEmpty)
          const SizedBox(height: 9)
        else
          _line(line.trim()),
    ],
  );
}
