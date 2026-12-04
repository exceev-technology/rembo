import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rembo/core/data/app_state.dart';
import 'package:rembo/core/data/local_backend.dart';
import 'package:rembo/core/data/models.dart';
import 'package:rembo/features/whatsapp/whatsapp.dart';

class _LinkBackend extends DemoBackend {
  _LinkBackend(this.serverUser) : super(latency: Duration.zero);
  final AppUser serverUser;

  @override
  bool get isDemo => false;

  @override
  bool get isLocal => false;

  @override
  Future<AppUser?> restoreSession() async => serverUser;
}

void main() {
  for (final linked in [false, true]) {
    testWidgets('capture routes according to server link: $linked', (
      tester,
    ) async {
      const companyNumber = '212600000001';
      final account = DemoBackend.marius;
      final state = AppState(
        _LinkBackend(linked ? account.withWhatsApp('+212600000099') : account),
      )..user = account;
      addTearDown(state.dispose);
      final opened = <String>[];

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: MaterialApp(
            home: Scaffold(
              body: Builder(
                builder: (context) => TextButton(
                  onPressed: () => openWhatsAppForExpense(
                    context,
                    number: companyNumber,
                    open: (url) async {
                      opened.add(url);
                      return true;
                    },
                  ),
                  child: const Text('Envoyer par WhatsApp'),
                ),
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.text('Envoyer par WhatsApp'));
      await tester.pumpAndSettle();
      expect(opened, linked ? ['https://wa.me/$companyNumber'] : isEmpty);
      expect(
        find.byKey(const ValueKey('whatsapp-request')),
        linked ? findsNothing : findsOneWidget,
      );
    });
  }
}
