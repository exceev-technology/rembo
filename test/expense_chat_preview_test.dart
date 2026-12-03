import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import '../tool/preview_expense_chat.dart';

void main() {
  testWidgets(
    'browser preview follows a correction and keeps the active draft',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(414, 896);
      addTearDown(tester.view.reset);

    final app = (await tester.runAsync(() async {
      for (final (family, asset) in [
        ('Archivo', 'assets/fonts/archivo.ttf'),
        ('Instrument Sans', 'assets/fonts/instrumentsans.ttf'),
        ('JetBrains Mono', 'assets/fonts/jetbrainsmono.ttf'),
        ('MaterialIcons', 'fonts/MaterialIcons-Regular.otf'),
      ]) {
        await (FontLoader(family)..addFont(rootBundle.load(asset))).load();
      }
      return createExpenseChatPreview();
    }))!;
      addTearDown(app.state.dispose);
      const captureKey = ValueKey('chat-preview');
      await tester.pumpWidget(RepaintBoundary(key: captureKey, child: app));
    await tester.pumpAndSettle();

      Future<void> send(String input) async {
        await tester.enterText(find.byType(TextField), input);
        await tester.tap(find.byTooltip('Envoyer'));
        await tester.pumpAndSettle();
      }

      await send('Taxi, 50 DH');
      await send('En fait, 60 DH pour le client Atlas');
      expect(find.textContaining('Montant : 60,00 MAD'), findsOneWidget);
      expect(find.textContaining('Projet ou client : Atlas'), findsOneWidget);
      expect(find.text('Vérifier la dépense'), findsOneWidget);

      const screenshot = String.fromEnvironment('REMBO_PREVIEW_SCREENSHOT');
      if (screenshot.isNotEmpty) {
        final boundary = tester.renderObject<RenderRepaintBoundary>(
          find.byKey(captureKey),
        );
        await tester.runAsync(() async {
          final image = await boundary.toImage(pixelRatio: 2);
          final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
          await File(screenshot).writeAsBytes(bytes!.buffer.asUint8List());
          image.dispose();
        });
      }

      await send('Quel est le délai ?');
      expect(
        find.textContaining('Délai de déclaration : 60 jours'),
        findsOneWidget,
      );
      expect(find.text('Vérifier la dépense'), findsOneWidget);
    },
  );
}
