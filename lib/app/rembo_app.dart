import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';

import '../core/data/app_state.dart';
import '../core/l10n/l10n.dart';
import '../core/theme/rembo_theme.dart';
import '../core/theme/rembo_tokens.dart';
import '../features/chat/expense_chat_screen.dart';
import '../features/expenses/receipt_picker.dart';
import 'app_router.dart';
import 'app_routes.dart';

class RemboApp extends StatefulWidget {
  const RemboApp({
    super.key,
    required this.state,
    this.initialRoute = AppRoutes.home,
    this.receiptPicker = pickWithDevice,
  });
  final AppState state;
  final String initialRoute;

  /// How the screens obtain a receipt; tests hand over a picture instead.
  final ReceiptPicker receiptPicker;

  @override
  State<RemboApp> createState() => _RemboAppState();
}

class _RemboAppState extends State<RemboApp> {
  final _navigator = GlobalKey<NavigatorState>();
  bool _chatOpen = false;

  Future<void> _openChat() async {
    final overlay = _navigator.currentState?.overlay;
    if (_chatOpen || overlay == null) return;
    setState(() => _chatOpen = true);
    try {
      await showModalBottomSheet<void>(
        context: overlay.context,
        isScrollControlled: true,
        useSafeArea: true,
        showDragHandle: true,
        clipBehavior: Clip.antiAlias,
        backgroundColor: RemboColors.card,
        builder: (context) => FractionallySizedBox(
          heightFactor: .92,
          child: const ExpenseChatScreen(panel: true),
        ),
      );
    } finally {
      if (mounted) setState(() => _chatOpen = false);
    }
  }

  @override
  Widget build(BuildContext context) => ReceiptPickerScope(
    picker: widget.receiptPicker,
    child: AppScope(
      state: widget.state,
      child: ValueListenableBuilder<Locale>(
        valueListenable: appLocale,
        builder: (context, locale, _) => MaterialApp(
          title: 'REMBO',
          navigatorKey: _navigator,
          debugShowCheckedModeBanner: false,
          theme: RemboTheme.light(),
          locale: locale,
          supportedLocales: [for (final (l, _) in appLanguages) l],
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          initialRoute: widget.initialRoute,
          onGenerateInitialRoutes: (route) => [
            AppRouter.onGenerateRoute(RouteSettings(name: route)),
          ],
          onGenerateRoute: AppRouter.onGenerateRoute,
          builder: (context, child) => ListenableBuilder(
            listenable: widget.state,
            builder: (context, _) {
              final state = widget.state;
              final keyboard = MediaQuery.viewInsetsOf(context).bottom > 0;
              final available =
                  state.user?.companyId != null &&
                  !state.isLocal &&
                  !state.isDemo &&
                  widget.initialRoute != AppRoutes.expenseChat;
              return Stack(
                fit: StackFit.expand,
                children: [
                  ?child,
                  if (available && !_chatOpen && !keyboard)
                    PositionedDirectional(
                      end: 16,
                      bottom: MediaQuery.paddingOf(context).bottom + 80,
                      child: Semantics(
                        label: tr('Ouvrir le chat REMBO'),
                        child: FloatingActionButton.small(
                          heroTag: null,
                          key: const ValueKey('rembo-chat-launcher'),
                          backgroundColor: RemboColors.indigo,
                          foregroundColor: Colors.white,
                          onPressed: _openChat,
                          child: const Icon(Icons.chat_bubble_outline_rounded),
                        ),
                      ),
                    ),
                ],
              );
            },
          ),
        ),
      ),
    ),
  );
}
