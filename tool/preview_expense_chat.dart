import 'package:flutter/widgets.dart';
import 'package:rembo/app/app_routes.dart';
import 'package:rembo/app/rembo_app.dart';
import 'package:rembo/core/data/app_state.dart';
import 'package:rembo/core/data/local_backend.dart';

/// Browser illustration using the actual application and a fictional account.
/// Run with Flutter's web-server device using this file as the target.
Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(await createExpenseChatPreview());
}

Future<RemboApp> createExpenseChatPreview() async {
  final state = AppState(_PreviewBackend());
  await state.signIn(DemoBackend.marius.email, 'demo');
  return RemboApp(state: state, initialRoute: AppRoutes.expenseChat);
}

class _PreviewBackend extends DemoBackend {
  _PreviewBackend() : super(latency: Duration.zero);

  @override
  Future<Map<String, dynamic>> expenseChat(Map<String, Object?> request) async {
    // This preview uses no server and sends no information to an AI provider.
    final message = request['message'] as String? ?? '';
    final text = message.toLowerCase();
    final old = request['draft'] as Map<String, dynamic>?;
    Map<String, dynamic> respond(
      String reply, {
      Map<String, dynamic>? draft,
      String? lookup,
    }) => {
      'message': message,
      'reply': reply,
      'draft': draft ?? old,
      if (lookup != null)
        'lookup': <String, dynamic>{'kind': lookup, 'query': ''},
    };

    if (RegExp(r'délai|règle|justificatif|plafond|politique').hasMatch(text)) {
      return respond('', lookup: 'policy');
    }
    if (RegExp(r'statut|où en|mes dépenses').hasMatch(text)) {
      return respond('', lookup: 'status');
    }

    final taxi = text.contains('taxi');
    final amount = RegExp(r'(\d+)(?:[,.](\d{1,2}))?\s*(?:dh|mad|dirham)')
        .firstMatch(text);
    final project = RegExp(
      r'(?:client|projet)\s+([^,.!?]+)',
      caseSensitive: false,
    ).firstMatch(message)?.group(1)?.trim();
    if (!taxi && (old == null || (amount == null && project == null))) {
      return respond(
        'Dans cette démonstration, tu peux essayer « Taxi, 50 DH », '
        '« En fait, 60 DH pour le client Atlas » ou « Quel est le délai ? ».',
      );
    }

    final draft = <String, dynamic>{
      'id': '5d8356bf-45d7-4de9-b4ab-2837baf61f01',
      'supplier': 'Taxi',
      'category': 'Transport',
      'reason': 'Course en taxi',
      ...?old,
      if (amount != null)
        'amountCents':
            int.parse(amount.group(1)!) * 100 +
            int.parse((amount.group(2) ?? '').padRight(2, '0')),
      'project': ?project,
    };
    final cents = (draft['amountCents'] as int?) ?? 0;
    final sum = (cents / 100).toStringAsFixed(2).replaceAll('.', ',');
    return respond(
      '• Fournisseur : Taxi\n'
      '• Montant : ${cents == 0 ? 'À compléter' : '$sum MAD'}\n'
      '• Catégorie : Transport\n'
      '• Projet ou client : ${draft['project'] ?? 'Non renseigné'}\n\n'
      '${cents == 0 ? 'Combien a coûté la course ?' : 'Tu peux vérifier la dépense dans le formulaire.'}',
      draft: draft,
    );
  }
}
