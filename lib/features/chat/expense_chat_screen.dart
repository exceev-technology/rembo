import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:record/record.dart';

import '../../core/data/app_state.dart';
import '../../core/data/chat_history.dart';
import '../../core/widgets/rembo_widgets.dart';
import '../expenses/expense_form_screen.dart';

class ExpenseChatScreen extends StatefulWidget {
  const ExpenseChatScreen({super.key, this.panel = false, this.active = true});

  final bool panel;
  final bool active;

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
  AudioRecorder? _recorder;
  Directory? _recordingDirectory;
  bool _recording = false;
  bool _changingRecording = false;
  int _recordingGeneration = 0;
  late final AppLifecycleListener _recordingLifecycle;

  @override
  void initState() {
    super.initState();
    _recordingLifecycle = AppLifecycleListener(onPause: _cancelRecording);
  }

  @override
  void didUpdateWidget(covariant ExpenseChatScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.active && !widget.active) _cancelRecording();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.of(context);
    final account = state.chatAccount;
    if (_history == state.chat && _account == account) return;
    _cancelRecording();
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
    _recordingLifecycle.dispose();
    _recordingGeneration++;
    final recorder = _recorder;
    final directory = _recordingDirectory;
    if (recorder != null) {
      unawaited(
        recorder.dispose().whenComplete(() => _deleteRecording(directory)),
      );
    }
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

  Future<void> _startRecording() async {
    if (_changingRecording || _recording) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _error = null;
      _changingRecording = true;
    });
    final generation = ++_recordingGeneration;
    final recorder = _recorder ??= AudioRecorder();
    Directory? directory;
    try {
      if (!await recorder.hasPermission()) {
        throw const RemboException('Autorisez REMBO à utiliser le microphone.');
      }
      if (!mounted || generation != _recordingGeneration) return;
      directory = await Directory.systemTemp.createTemp('rembo-chat-');
      if (!mounted || generation != _recordingGeneration) return;
      if (_played) await _stopPlayback();
      if (!mounted || generation != _recordingGeneration) return;
      await recorder.start(
        const RecordConfig(encoder: AudioEncoder.aacLc, numChannels: 1),
        path: '${directory.path}/voice.m4a',
      );
      if (!mounted) return;
      if (generation != _recordingGeneration) {
        await recorder.cancel();
        return;
      }
      _recordingDirectory = directory;
      directory = null;
      setState(() => _recording = true);
    } on RemboException catch (error) {
      if (mounted) setState(() => _error = tr(error.message));
    } catch (_) {
      if (mounted) {
        setState(() => _error = tr('Impossible d’enregistrer le vocal.'));
      }
    } finally {
      await _deleteRecording(directory);
      if (mounted) setState(() => _changingRecording = false);
    }
  }

  void _cancelRecording() {
    _recordingGeneration++;
    if (_recording && !_changingRecording) {
      unawaited(_finishRecording(send: false));
    }
  }

  Future<void> _deleteRecording(Directory? directory) async {
    try {
      await directory?.delete(recursive: true);
    } on FileSystemException {
      // The recorder or OS may have already removed the temporary files.
    }
  }

  Future<void> _finishRecording({required bool send}) async {
    if (!_recording || _changingRecording) return;
    setState(() => _changingRecording = true);
    final generation = _recordingGeneration;
    final directory = _recordingDirectory;
    _recordingDirectory = null;
    try {
      if (!send) {
        await _recorder!.cancel();
        return;
      }
      final path = await _recorder!.stop();
      if (!mounted || generation != _recordingGeneration) return;
      if (path == null) {
        throw const RemboException('Le vocal est vide.');
      }
      final file = File(path);
      final length = await file.length();
      if (length == 0) throw const RemboException('Le vocal est vide.');
      if (length > 5 * 1024 * 1024) {
        throw const RemboException('Le vocal dépasse 5 Mo.');
      }
      final bytes = await file.readAsBytes();
      if (mounted && generation == _recordingGeneration) {
        unawaited(_send(voice: bytes));
      }
    } on RemboException catch (error) {
      if (mounted) setState(() => _error = tr(error.message));
    } catch (_) {
      if (mounted) {
        setState(() => _error = tr('Impossible d’enregistrer le vocal.'));
      }
    } finally {
      await _deleteRecording(directory);
      if (mounted) {
        setState(() {
          _recording = false;
          _changingRecording = false;
        });
      }
    }
  }

  Future<void> _send({Uint8List? voice}) async {
    final message = _input.text.trim();
    final state = AppScope.read(context);
    final history = state.chat;
    final thread = history.active;
    final account = state.chatAccount;
    if (!history.ready ||
        thread == null ||
        thread.busy ||
        !history.belongsTo(account) ||
        (voice == null && message.isEmpty)) {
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
      if (voice != null) {
        request['audio'] = base64Encode(voice);
        request['mime'] = 'audio/mp4';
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
        if (voice == null && _input.text.trim() == message) _input.clear();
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
    final voiceInProgress = _recording || _changingRecording;
    final canSend = ready && !busy && !voiceInProgress;
    final supportsMicrophone =
        !kIsWeb &&
        (defaultTargetPlatform == TargetPlatform.android ||
            defaultTargetPlatform == TargetPlatform.iOS);
    return Scaffold(
      backgroundColor: RemboColors.card,
      appBar: AppBar(
        backgroundColor: RemboColors.card,
        title: const RemboLogo(
          key: ValueKey('chat-brand-mark'),
          size: 31,
          showWordmark: false,
        ),
        shape: const Border(bottom: BorderSide(color: RemboColors.border)),
        automaticallyImplyLeading: !widget.panel,
        scrolledUnderElevation: 0,
        actions: [
          PopupMenuButton<({ChatThread thread, bool delete})>(
            tooltip: tr('Historique des conversations'),
            icon: const Icon(Icons.history_rounded),
            enabled:
                !voiceInProgress && sameAccount && history.threads.isNotEmpty,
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
            icon: const Icon(Icons.add_comment_outlined, size: 22),
            onPressed: !ready || voiceInProgress || turns.isEmpty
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
                    colors: [RemboColors.card, RemboColors.background],
                  ),
                ),
                child: ListView.separated(
                  controller: _scroll,
                  reverse: turns.isNotEmpty,
                  keyboardDismissBehavior:
                      ScrollViewKeyboardDismissBehavior.onDrag,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 18,
                  ),
                  itemCount: turns.isEmpty ? 1 : turns.length,
                  separatorBuilder: (_, _) => const SizedBox(height: 16),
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
                margin: const EdgeInsets.fromLTRB(16, 4, 16, 6),
                decoration: BoxDecoration(
                  color: RemboColors.surface,
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(color: RemboColors.border),
                ),
                child: TextButton.icon(
                  onPressed: busy ? null : () => _review(state),
                  icon: const Icon(Icons.receipt_long_outlined, size: 19),
                  label: Text(tr('Vérifier la dépense')),
                ),
              ),
            _ChatComposer(
              controller: _input,
              enabled: ready && !_changingRecording,
              recording: _recording,
              showMicrophone: supportsMicrophone,
              onRecord: canSend && widget.active ? _startRecording : null,
              onCancelRecording: _changingRecording ? null : _cancelRecording,
              onSendRecording: _changingRecording
                  ? null
                  : () => _finishRecording(send: true),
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
    required this.recording,
    required this.showMicrophone,
    this.onRecord,
    this.onCancelRecording,
    this.onSendRecording,
    this.onSend,
  });

  final TextEditingController controller;
  final bool enabled;
  final bool recording;
  final bool showMicrophone;
  final VoidCallback? onRecord;
  final VoidCallback? onCancelRecording;
  final VoidCallback? onSendRecording;
  final VoidCallback? onSend;

  @override
  Widget build(BuildContext context) {
    final outline = OutlineInputBorder(
      borderRadius: BorderRadius.circular(18),
      borderSide: const BorderSide(color: RemboColors.border),
    );
    return DecoratedBox(
      decoration: const BoxDecoration(
        color: RemboColors.card,
        border: Border(top: BorderSide(color: RemboColors.border)),
      ),
      child: Padding(
        padding: const EdgeInsetsDirectional.fromSTEB(12, 8, 14, 8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            if (showMicrophone)
              IconButton.filledTonal(
                style: IconButton.styleFrom(
                  backgroundColor: recording
                      ? RemboColors.dangerTint
                      : RemboColors.surface,
                ),
                onPressed: recording ? onCancelRecording : onRecord,
                tooltip: tr(
                  recording ? 'Annuler le vocal' : 'Enregistrer un vocal',
                ),
                icon: Icon(
                  recording
                      ? Icons.delete_outline_rounded
                      : Icons.mic_none_rounded,
                  size: 23,
                ),
                color: recording
                    ? Theme.of(context).colorScheme.error
                    : RemboColors.indigo,
              ),
            if (showMicrophone) const SizedBox(width: 6),
            Expanded(
              child: recording
                  ? Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 12,
                      ),
                      child: Text(
                        tr('Enregistrement en cours…'),
                        style: RemboText.body.copyWith(
                          color: Theme.of(context).colorScheme.error,
                        ),
                      ),
                    )
                  : TextField(
                      controller: controller,
                      enabled: enabled,
                      style: RemboText.body,
                      maxLines: 3,
                      minLines: 1,
                      decoration: InputDecoration(
                        filled: true,
                        hintText: tr('Votre message'),
                        hintStyle: RemboText.body.copyWith(
                          color: RemboColors.muted,
                        ),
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
                onPressed: recording
                    ? onSendRecording
                    : (value.text.trim().isEmpty ? null : onSend),
                tooltip: tr(recording ? 'Envoyer le vocal' : 'Envoyer'),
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
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      DecoratedBox(
        decoration: BoxDecoration(
          gradient: const LinearGradient(
            begin: AlignmentDirectional.topStart,
            end: AlignmentDirectional.bottomEnd,
            colors: [RemboColors.surface, Color(0xFFF6F2FF)],
          ),
          border: Border.all(color: RemboColors.border),
          borderRadius: BorderRadius.circular(26),
        ),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 14, 20, 22),
          child: Column(
            children: [
              Image.asset(
                'assets/images/art_chat_welcome.webp',
                key: const ValueKey('rembo-chat-welcome-art'),
                height: 130,
                width: 200,
                fit: BoxFit.contain,
                excludeFromSemantics: true,
              ),
              const SizedBox(height: 6),
              Text(
                tr('Comment puis-je vous aider ?'),
                style: RemboText.display.copyWith(fontSize: 26),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 8),
              Text(
                tr(
                  'Décrivez une dépense ou posez une question sur vos remboursements.',
                ),
                style: RemboText.body.copyWith(color: RemboColors.muted),
                textAlign: TextAlign.center,
              ),
            ],
          ),
        ),
      ),
      const SizedBox(height: 14),
      for (final (label, prompt, icon) in [
        (
          tr('Délai de déclaration'),
          tr('Quel est le délai de déclaration ?'),
          Icons.calendar_today_outlined,
        ),
        (
          tr('Mes dépenses'),
          tr('Où en sont mes dépenses ?'),
          Icons.receipt_long_outlined,
        ),
      ])
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: OutlinedButton(
            style: OutlinedButton.styleFrom(
              backgroundColor: RemboColors.card,
              foregroundColor: RemboColors.indigo,
              side: const BorderSide(color: RemboColors.border),
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(16),
              ),
            ),
            onPressed: onPrompt == null ? null : () => onPrompt!(prompt),
            child: Row(
              children: [
                Icon(icon, size: 19),
                const SizedBox(width: 12),
                Expanded(child: Text(label, style: RemboText.subtitle)),
                const Icon(Icons.chevron_right_rounded, size: 20),
              ],
            ),
          ),
        ),
    ],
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
  Widget build(BuildContext context) {
    final alignment = person
        ? AlignmentDirectional.centerEnd
        : AlignmentDirectional.centerStart;
    return FractionallySizedBox(
      widthFactor: person ? .82 : 1,
      alignment: alignment,
      child: Align(
        alignment: alignment,
        child: DecoratedBox(
          decoration: BoxDecoration(
            color: person ? RemboColors.indigo : RemboColors.card,
            border: person ? null : Border.all(color: RemboColors.border),
            borderRadius: BorderRadiusDirectional.only(
              topStart: const Radius.circular(20),
              topEnd: const Radius.circular(20),
              bottomStart: Radius.circular(person ? 20 : 6),
              bottomEnd: Radius.circular(person ? 6 : 20),
            ),
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 13, horizontal: 15),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                if (person)
                  Text(
                    body,
                    style: RemboText.body.copyWith(color: Colors.white),
                  )
                else ...[
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      ExcludeSemantics(
                        child: DecoratedBox(
                          decoration: BoxDecoration(
                            color: RemboColors.surface,
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: const Padding(
                            padding: EdgeInsets.all(6),
                            child: RemboLogo(size: 15, showWordmark: false),
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      const Text('Rembo', style: RemboText.subtitle),
                    ],
                  ),
                  const SizedBox(height: 10),
                  _ReplyContent(body),
                ],
                if (onPlay != null) ...[
                  const SizedBox(height: 8),
                  FilledButton.tonalIcon(
                    onPressed: onPlay,
                    icon: const Icon(
                      Icons.play_circle_outline_rounded,
                      size: 20,
                    ),
                    label: Text(tr('Écouter la réponse')),
                    style: FilledButton.styleFrom(
                      backgroundColor: RemboColors.surface,
                      foregroundColor: RemboColors.night,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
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
