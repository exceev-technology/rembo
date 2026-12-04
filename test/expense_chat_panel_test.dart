import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rembo/app/rembo_app.dart';
import 'package:rembo/core/data/app_state.dart';
import 'package:rembo/core/data/chat_history.dart';
import 'package:rembo/core/data/local_backend.dart';
import 'package:rembo/core/data/local_store.dart';
import 'package:rembo/core/data/models.dart';
import 'package:rembo/core/l10n/l10n.dart';
import 'package:rembo/core/theme/rembo_tokens.dart';
import 'package:rembo/features/chat/expense_chat_screen.dart';

class _ConnectedDemo extends DemoBackend {
  _ConnectedDemo() : super(latency: Duration.zero);

  @override
  bool get isDemo => false;
}

void main() {
  testWidgets('chat stays in the bottom navigation across main pages', (
    tester,
  ) async {
    final state = AppState(
      _ConnectedDemo(),
      chat: ChatHistory(store: (_) async => MemoryStore()),
    );
    addTearDown(state.dispose);
    await tester.runAsync(() => state.signIn(DemoBackend.marius.email, 'x'));
    await tester.pumpWidget(RemboApp(state: state));
    await tester.pumpAndSettle();

    const chatTab = ValueKey('tab-chat');
    expect(find.byKey(chatTab), findsOneWidget);
    expect(
      tester.widget<NavigationDestination>(find.byKey(chatTab)).label,
      'Chat',
    );
    final inactiveHighlight = tester.widget<Container>(
      find.byKey(const ValueKey('chat-highlight')),
    );
    expect(
      (inactiveHighlight.decoration as BoxDecoration).color,
      RemboColors.surface,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('chat-highlight')),
        matching: find.byIcon(Icons.sms_outlined),
      ),
      findsOneWidget,
    );

    expect(find.byKey(const ValueKey('rembo-chat-launcher')), findsNothing);
    expect(find.byType(FloatingActionButton), findsNothing);

    for (final tab in ['tab-expenses', 'tab-activity', 'tab-profile']) {
      await tester.tap(find.byKey(ValueKey(tab)));
      await tester.pumpAndSettle();
      expect(find.byKey(chatTab), findsOneWidget);
    }

    await tester.tap(find.byKey(chatTab));
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseChatScreen), findsOneWidget);
    final activeHighlight = tester.widget<Container>(
      find.byKey(const ValueKey('chat-highlight-selected')),
    );
    expect(
      (activeHighlight.decoration as BoxDecoration).color,
      RemboColors.indigo,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('chat-highlight-selected')),
        matching: find.byIcon(Icons.sms_rounded),
      ),
      findsOneWidget,
    );

    expect(
      find.byKey(const ValueKey('rembo-chat-welcome-art')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('tab-expenses')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(chatTab));
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseChatScreen), findsOneWidget);

    state.chat.append(
      state.chat.active!,
      message: 'Taxi pour Atlas',
      reply: 'Combien avez-vous payé ?',
      draft: null,
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('tab-profile')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(chatTab));
    await tester.pumpAndSettle();
    expect(find.text('Taxi pour Atlas'), findsOneWidget);

    Future<void> openDeleteDialog() async {
      await tester.tap(find.byTooltip('Historique des conversations'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Supprimer la conversation'));
      await tester.pumpAndSettle();
      expect(find.text('Supprimer cette conversation ?'), findsOneWidget);
    }

    await openDeleteDialog();
    await tester.tap(find.text('Annuler'));
    await tester.pumpAndSettle();
    expect(find.text('Taxi pour Atlas'), findsOneWidget);

    await openDeleteDialog();
    await tester.tap(find.text('Supprimer'));
    await tester.pumpAndSettle();
    expect(find.text('Taxi pour Atlas'), findsNothing);
    expect(state.chat.threads, isEmpty);
  });

  testWidgets('chat navigation leaves both exception actions available', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(360, 760);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final state = AppState(
      _ConnectedDemo(),
      chat: ChatHistory(store: (_) async => MemoryStore()),
    );
    addTearDown(state.dispose);
    await tester.runAsync(() => state.signIn(DemoBackend.salma.email, 'x'));
    final expense = state.exceptions.first;
    await tester.pumpWidget(RemboApp(state: state));
    await tester.pumpAndSettle();
    const chatTab = ValueKey('tab-chat');

    await tester.tap(find.byKey(const ValueKey('tab-exceptions')));
    await tester.pumpAndSettle();
    expect(find.byKey(chatTab), findsOneWidget);
    final entry = find.byKey(ValueKey('exception-${expense.id}'));
    await tester.ensureVisible(entry);
    await tester.tap(entry);
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('rembo-chat-launcher')), findsNothing);
    expect(find.byKey(chatTab), findsNothing);
    final approve = find.byKey(const ValueKey('decision-approve'));
    final reject = find.byKey(const ValueKey('decision-reject'));
    expect(approve.hitTestable(), findsOneWidget);
    expect(reject.hitTestable(), findsOneWidget);
    await tester.tap(approve);
    await tester.pumpAndSettle();
    expect(state.byId(expense.id)?.status, ExpenseStatus.approved);
    expect(find.byKey(chatTab), findsOneWidget);
  });

  testWidgets('the chat tab fits a narrow Arabic accountant screen', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 720);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final previous = appLocale.value;
    appLocale.value = const Locale('ar');
    addTearDown(() => appLocale.value = previous);

    final state = AppState(
      _ConnectedDemo(),
      chat: ChatHistory(store: (_) async => MemoryStore()),
    );
    addTearDown(state.dispose);
    await tester.runAsync(() => state.signIn(DemoBackend.nadia.email, 'x'));
    await tester.pumpWidget(RemboApp(state: state));
    await tester.pumpAndSettle();
    final chat = find.byKey(const ValueKey('tab-chat'));

    expect(find.byType(NavigationDestination), findsNWidgets(5));
    expect(tester.widget<NavigationDestination>(chat).label, 'محادثة');
    expect(Directionality.of(tester.element(chat)), TextDirection.rtl);
    await tester.tap(chat);
    await tester.pumpAndSettle();
    expect(find.byType(ExpenseChatScreen), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('demo navigation does not offer the connected assistant', (
    tester,
  ) async {
    final state = AppState(DemoBackend(latency: Duration.zero));
    addTearDown(state.dispose);
    await tester.runAsync(() => state.signIn(DemoBackend.marius.email, 'x'));
    await tester.pumpWidget(RemboApp(state: state));
    await tester.pumpAndSettle();

    expect(find.byType(NavigationDestination), findsNWidgets(4));
    expect(find.byKey(const ValueKey('tab-chat')), findsNothing);
    expect(find.byType(ExpenseChatScreen), findsNothing);
  });

  testWidgets('the chat composer stays directly above the Android keyboard', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(360, 760);
    addTearDown(tester.view.reset);
    final state = AppState(
      _ConnectedDemo(),
      chat: ChatHistory(store: (_) async => MemoryStore()),
    );
    addTearDown(state.dispose);
    await tester.runAsync(() => state.signIn(DemoBackend.marius.email, 'x'));
    await tester.pumpWidget(RemboApp(state: state));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('tab-chat')));
    await tester.pumpAndSettle();

    final thread = state.chat.active!;
    for (var i = 0; i < 10; i++) {
      state.chat.append(
        thread,
        message: 'Question $i',
        reply: 'Réponse $i',
        draft: null,
      );
    }
    await tester.pumpAndSettle();
    await tester.tap(find.byType(TextField));
    tester.view.viewInsets = const FakeViewPadding(bottom: 275);
    await tester.pumpAndSettle();

    final bottom = tester.getBottomLeft(find.byType(TextField)).dy;
    expect(760 - 275 - bottom, inInclusiveRange(0, 24));
    expect(find.byKey(const ValueKey('tab-chat')), findsNothing);
    expect(find.text('Réponse 9').hitTestable(), findsOneWidget);

    tester.view.resetViewInsets();
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('tab-chat')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
