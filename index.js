const { default: makeWASocket, DisconnectReason, useMultiFileAuthState } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const { createClient } = require('@supabase/supabase-js');
const express = require('express');
const cors = require('cors');
require('dotenv').config();

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const BOT_START_HOUR = parseInt(process.env.BOT_START_HOUR || '7');
const BOT_END_HOUR = parseInt(process.env.BOT_END_HOUR || '20');

console.log(`⚙️ Bot configurado - Horário: ${BOT_START_HOUR}h às ${BOT_END_HOUR}h`);

// =====================================================
// 🌐 SERVIDOR HTTP PARA RECEBER MENSAGENS DO PAINEL
// =====================================================
const app = express();
app.use(cors());
app.use(express.json());

let sock = null;

app.post('/send-message', async (req, res) => {
  try {
    const { phone, message } = req.body;
    
    if (!sock) {
      console.error('❌ Bot não está conectado ao WhatsApp');
      return res.status(500).json({ error: 'Bot não está conectado ao WhatsApp' });
    }
    
    if (!phone || !message) {
      console.error('❌ Phone ou message não fornecidos');
      return res.status(400).json({ error: 'Phone e message são obrigatórios' });
    }
    
    const jid = phone.includes('@s.whatsapp.net') ? phone : `${phone}@s.whatsapp.net`;
    
    console.log(`\n📤 ENVIANDO MENSAGEM DO PAINEL`);
    console.log(`   Para: ${phone}`);
    console.log(`   Texto: "${message.substring(0, 50)}..."`);
    
    await sock.sendMessage(jid, { text: message });
    
    console.log(`✅ Mensagem enviada com sucesso para ${phone}`);
    
    res.json({ success: true, message: 'Mensagem enviada com sucesso' });
  } catch (error) {
    console.error('❌ Erro ao enviar mensagem:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    connected: sock !== null,
    botNumber: sock?.user?.id?.split(':')[0] || null,
    timestamp: new Date().toISOString()
  });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n🌐 Servidor HTTP do bot rodando em: http://localhost:${PORT}`);
  console.log(`   POST /send-message  -> Envia mensagem para WhatsApp`);
  console.log(`   GET  /health        -> Verifica status do bot\n`);
});

// =====================================================
// 🤖 LÓGICA DO BOT (WHATSAPP)
// =====================================================

function isWithinBusinessHours() {
  const now = new Date();
  const hour = now.getHours();
  return hour >= BOT_START_HOUR && hour < BOT_END_HOUR;
}

async function getCompanyByPhone(phone) {
  const { data, error } = await supabase
    .from('companies')
    .select('*')
    .eq('whatsapp_number', phone)
    .eq('is_active', true)
    .single();
  
  if (error) {
    console.error('❌ Erro ao buscar empresa:', error.message);
    return null;
  }
  return data;
}

async function getBotFlow(classId) {
  const { data, error } = await supabase
    .from('bot_flows')
    .select('*')
    .eq('class_id', classId)
    .order('step', { ascending: true });
  
  if (error) {
    console.error('❌ Erro ao buscar fluxo:', error.message);
    return [];
  }
  return data || [];
}

// ✅ CORRIGIDO: Retorna informações da conversa existente (não apenas null)
async function getOrCreateSession(clientPhone, companyId, pushName = null) {
  console.log(`🔍 Buscando conversa para: ${clientPhone}`);
  
  // 1️⃣ PRIMEIRO: Verifica se existe conversa COM VENDEDOR ou NA FILA
  const { data: activeConv, error: activeError } = await supabase
    .from('conversations')
    .select('*')
    .eq('client_phone', clientPhone)
    .eq('company_id', companyId)
    .in('status', ['waiting', 'active', 'in_service'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (activeError) {
    console.error('❌ Erro ao buscar conversa ativa:', activeError.message);
  }

  // ✅ SE EXISTE CONVERSA COM VENDEDOR OU NA FILA, retorna com flag
  if (activeConv) {
    console.log(`⚠️  Conversa está com humano ou na fila (status: ${activeConv.status})`);
    return { 
      session: activeConv, 
      shouldRespond: false // Não deve responder, mas deve salvar mensagem
    };
  }

  // 2️⃣ SEGUNDO: Busca conversa ATIVA DO BOT (fluxo em andamento)
  const { data: botConv, error: botError } = await supabase
    .from('conversations')
    .select('*')
    .eq('client_phone', clientPhone)
    .eq('company_id', companyId)
    .eq('status', 'bot')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (botError) {
    console.error('❌ Erro ao buscar conversa do bot:', botError.message);
  }

  // ✅ Se encontrou conversa do bot, continua o fluxo
  if (botConv) {
    console.log(`♻️ Continuando fluxo do bot: ${botConv.id} (step: ${botConv.current_step})`);
    return { 
      session: botConv, 
      shouldRespond: true // Deve responder normalmente
    };
  }

  // 3️⃣ TERCEIRO: Não existe nenhuma conversa ativa → Cria nova
  console.log(`🆕 Criando nova conversa do bot para: ${clientPhone}`);
  const sessionId = `conv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const collectedData = pushName ? { nome: pushName } : {};
  
  const { data: newSession, error: insertError } = await supabase
    .from('conversations')
    .insert({
      id: sessionId,
      client_phone: clientPhone,
      company_id: companyId,
      status: 'bot',
      current_step: 0,
      collected_data: collectedData,
      last_message: null,
      last_message_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (insertError) {
    console.error('❌ Erro ao criar conversa:', insertError.message);
    return null;
  }

  console.log(`✅ Nova conversa do bot criada: ${newSession.id}`);
  if (pushName) console.log(`👤 Nome capturado: ${pushName}`);
  return { 
    session: newSession, 
    shouldRespond: true // Deve responder normalmente
  };
}

async function updateSession(sessionId, step, collectedData) {
  await supabase
    .from('conversations')
    .update({ 
      current_step: step, 
      collected_data: collectedData,
      last_message_at: new Date().toISOString()
    })
    .eq('id', sessionId);
}

async function saveMessage(conversationId, sender, text) {
  const messageId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const direction = sender === 'client' ? 'inbound' : 'outbound';
  
  const payload = {
    id: messageId,
    conversation_id: conversationId,
    sender: sender,
    text: text,
    direction: direction,
    created_at: new Date().toISOString(),
  };

  console.log(`💾 [SAVE MESSAGE] Conv: ${conversationId} | Sender: ${sender} | Dir: ${direction} | Text: ${text.substring(0, 40)}`);
  
  const { data, error } = await supabase.from('messages').insert(payload);
  
  if (error) {
    console.error('❌ ERRO AO SALVAR MENSAGEM:');
    console.error('   Erro:', error.message);
    console.error('   Código:', error.code);
    console.error('   Detalhes:', error.details);
    return false;
  }
  
  console.log(`✅ Mensagem salva: ${messageId}`);
  return true;
}

async function updateConversationLastMessage(sessionId, text, status) {
  const updateData = {
    last_message: text,
    last_message_at: new Date().toISOString(),
  };
  
  if (status) {
    updateData.status = status;
  }

  await supabase
    .from('conversations')
    .update(updateData)
    .eq('id', sessionId);
}

async function connectBot() {
  console.log('🔌 Iniciando conexão com WhatsApp...');
  
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');

  sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\n📱 Escaneie o QR Code:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log('❌ Conexão fechada. Reconectando:', shouldReconnect);
      if (shouldReconnect) {
        setTimeout(connectBot, 3000);
      }
    }

    if (connection === 'open') {
      console.log('✅ Bot conectado ao WhatsApp!');
      console.log(`📱 Número: ${sock.user.id.split(':')[0]}`);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    try {
      const msg = messages[0];
      
      if (!msg.message || msg.key.fromMe) {
        return;
      }

      const remoteJid = msg.key.remoteJidAlt || msg.key.remoteJid;
      
      if (!remoteJid || !remoteJid.includes('@s.whatsapp.net')) {
        return;
      }

      const clientPhone = remoteJid.replace('@s.whatsapp.net', '');
      const sendJid = remoteJid;

      const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
      const botPhone = sock.user.id.split(':')[0];
      const pushName = msg.pushName || null;

      console.log('\n' + '='.repeat(60));
      console.log(`📨 MENSAGEM RECEBIDA`);
      console.log(`   Cliente: ${clientPhone}`);
      console.log(`   Nome: ${pushName || 'N/A'}`);
      console.log(`   Bot: ${botPhone}`);
      console.log(`   Texto: "${text}"`);
      console.log('='.repeat(60));

      const company = await getCompanyByPhone(botPhone);
      if (!company) {
        console.log('❌ Empresa não encontrada para:', botPhone);
        return;
      }

      if (!isWithinBusinessHours()) {
        console.log('⏰ Fora do horário');
        const outOfHoursMsg = `Olá! 👋 Estamos fora do horário de atendimento.\n\nHorário: ${BOT_START_HOUR}h às ${BOT_END_HOUR}h`;
        await sock.sendMessage(sendJid, { text: outOfHoursMsg });
        return;
      }

      // ✅ Agora retorna objeto com session e flag shouldRespond
      const result = await getOrCreateSession(clientPhone, company.id, pushName);
      if (!result) {
        console.log('❌ Falha ao criar/buscar sessão');
        return;
      }

      const { session, shouldRespond } = result;

      // ✅ SEMPRE salva a mensagem do cliente (mesmo se não for responder)
      const clientMsgSaved = await saveMessage(session.id, 'client', text);
      if (!clientMsgSaved) {
        console.error('❌ Falha ao salvar mensagem do cliente');
        return;
      }

      // ✅ Atualiza última mensagem da conversa
      await updateConversationLastMessage(session.id, text, null);

      // ✅ Se não deve responder (está com vendedor), para aqui
      if (!shouldRespond) {
        console.log('🤐 BOT FICA EM SILÊNCIO - Mensagem foi salva e aparecerá no painel');
        return;
      }

      // A partir daqui, só executa se a conversa for do BOT
      const flows = await getBotFlow(company.class);
      if (!flows.length) {
        console.log('❌ Sem fluxos para class_id:', company.class);
        const noFlowMsg = 'Desculpe, não conseguimos processar sua solicitação no momento.';
        await sock.sendMessage(sendJid, { text: noFlowMsg });
        await saveMessage(session.id, 'bot', noFlowMsg);
        return;
      }

      const currentStep = session.current_step || 0;
      const collectedData = session.collected_data || {};

      console.log(`📊 Step atual: ${currentStep} de ${flows.length}`);

      if (currentStep > 0 && flows[currentStep - 1]) {
        const prevFlow = flows[currentStep - 1];
        collectedData[prevFlow.field_key] = text;
        console.log(`💾 Dado coletado: ${prevFlow.field_key} = ${text}`);
      }

      // Coleta finalizada
      if (currentStep >= flows.length) {
        console.log('✅ Coleta finalizada! Movendo para fila de atendimento');
        
        const finishMsg = `Perfeito! 😊 Vou te conectar com um atendente. Aguarde! ⏳`;

        await updateConversationLastMessage(session.id, finishMsg, 'waiting');
        
        await supabase
          .from('conversations')
          .update({ collected_data: collectedData })
          .eq('id', session.id);

        await saveMessage(session.id, 'bot', finishMsg);
        await sock.sendMessage(sendJid, { text: finishMsg });
        
        console.log('✅ Mensagem de transferência enviada - status mudou para "waiting"');
        return;
      }

      // Envia próxima pergunta
      const nextFlow = flows[currentStep];
      console.log(`🤖 Enviando: "${nextFlow.message}"`);
      
      await sock.sendMessage(sendJid, { text: nextFlow.message });
      await saveMessage(session.id, 'bot', nextFlow.message);
      await updateConversationLastMessage(session.id, nextFlow.message, null);
      await updateSession(session.id, currentStep + 1, collectedData);
      
      console.log('✅ Fluxo avançado');
      
    } catch (err) {
      console.error('💥 ERRO NO HANDLER:');
      console.error('   ', err.message);
      console.error('   Stack:', err.stack);
    }
  });
}

console.log('\n🤖 Iniciando NexusHub Bot...\n');
connectBot();