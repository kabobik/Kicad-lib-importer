/*
 * This program source code file is part of KiCad Web GUI (GPLv3+).
 *
 * Embind Bridge v1 implementation for KiCad 10.0.8 WebAssembly.
 * Bridges KiCad C++ frames (SCH_EDIT_FRAME, PCB_EDIT_FRAME, SYMBOL_EDIT_FRAME,
 * FOOTPRINT_EDIT_FRAME), PROPERTY_MANAGER, APPEARANCE_CONTROLS, and TOOL_MANAGER
 * to the standalone React/TypeScript Web GUI without exposing wxWidgets chrome.
 *
 * Licensed under the GNU General Public License version 3 or later.
 */

#include "kicad_web_bridge.h"

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <stdexcept>

#include <nlohmann/json.hpp>

#ifdef KICAD_WEB_BUILD_WITH_KICAD
#include <common.h>
#include <eda_draw_frame.h>
#include <class_draw_panel_gal.h>
#include <gal/graphics_abstraction_layer.h>
#include <view/view.h>
#include <tool/tool_manager.h>
#include <properties/property.h>
#include <properties/property_mgr.h>
#include <layer_ids.h>
#include <board.h>
#include <footprint.h>
#include <pcb_edit_frame.h>
#include <board_commit.h>
#include <widgets/appearance_controls.h>
#include <schematic.h>
#include <sch_edit_frame.h>
#include <sch_sheet.h>
#include <sch_sheet_path.h>
#include <sch_symbol.h>
#include <sch_commit.h>
#include <wx/aui/aui.h>
#include <wx/menu.h>
#endif

#ifdef __EMSCRIPTEN__
#include <emscripten/bind.h>
#endif

namespace fs = std::filesystem;
using json = nlohmann::json;

namespace kicad_web
{

namespace
{

std::string MapToolIdToKiCadAction( const std::string& aKind, const std::string& aToolId )
{
    const bool isBoard = ( aKind == "pcb" || aKind == "fp" );
    if( aToolId == "select" )
        return isBoard ? "pcbnew.InteractiveSelection.ClearSelection"
                       : "eeschema.InteractiveSelection.ClearSelection";
    if( aToolId == "line" )
        return isBoard ? "pcbnew.InteractiveRouter.SingleTrack"
                       : "eeschema.DrawingTool.placeWire";
    if( aToolId == "via" )
        return isBoard ? "pcbnew.InteractiveRouter.PlaceVia"
                       : "eeschema.DrawingTool.placeJunction";
    if( aToolId == "measure" )
        return isBoard ? "pcbnew.MeasureTool.interactive"
                       : "eeschema.MeasureTool.interactive";
    if( aToolId == "place" )
        return isBoard ? "pcbnew.InteractiveEdit.addFootprint"
                       : "eeschema.DrawingTool.placeSymbol";
    return {};
}

} // namespace

KiCadBridgeV1::KiCadBridgeV1()
{
    std::error_code ec;
    fs::create_directories( WORK_ROOT, ec );
}

KiCadBridgeV1::~KiCadBridgeV1()
{
    CloseDocument();
}

std::string KiCadBridgeV1::SanitizeWorkPath( const std::string& aRelPath ) const
{
    if( aRelPath.empty() )
        throw std::invalid_argument( "Empty project path" );

    fs::path rel( aRelPath );
    if( rel.is_absolute() )
        throw std::invalid_argument( "Absolute path rejected: " + aRelPath );

    fs::path clean;
    for( const auto& part : rel )
    {
        const std::string s = part.string();
        if( s.empty() || s == "." )
            continue;
        if( s == ".." )
            throw std::invalid_argument( "Path traversal rejected: " + aRelPath );
        clean /= part;
    }

    if( clean.empty() )
        throw std::invalid_argument( "Invalid empty normalized path" );

    return ( fs::path( WORK_ROOT ) / clean ).generic_string();
}

void KiCadBridgeV1::WriteFileBytes( const std::string& aRelPath,
                                    const std::vector<uint8_t>& aBytes )
{
    const std::string full = SanitizeWorkPath( aRelPath );
    const fs::path dst( full );
    fs::create_directories( dst.parent_path() );

    std::ofstream out( dst, std::ios::binary | std::ios::trunc );
    if( !out )
        throw std::runtime_error( "Failed to open MEMFS file for write: " + full );

    if( !aBytes.empty() )
        out.write( reinterpret_cast<const char*>( aBytes.data() ),
                   static_cast<std::streamsize>( aBytes.size() ) );

    if( std::find( m_knownFiles.begin(), m_knownFiles.end(), aRelPath ) == m_knownFiles.end() )
        m_knownFiles.push_back( aRelPath );
}

bool KiCadBridgeV1::ReadFileBytes( const std::string& aRelPath,
                                   std::vector<uint8_t>& aOut ) const
{
    const std::string full = SanitizeWorkPath( aRelPath );
    std::ifstream in( full, std::ios::binary | std::ios::ate );
    if( !in )
        return false;

    const auto size = in.tellg();
    in.seekg( 0, std::ios::beg );
    aOut.resize( static_cast<size_t>( std::max<std::streamoff>( 0, size ) ) );
    if( !aOut.empty() )
        in.read( reinterpret_cast<char*>( aOut.data() ), static_cast<std::streamsize>( aOut.size() ) );
    return true;
}

void KiCadBridgeV1::DeleteFile( const std::string& aRelPath )
{
    const std::string full = SanitizeWorkPath( aRelPath );
    std::error_code ec;
    fs::remove( full, ec );
    m_knownFiles.erase( std::remove( m_knownFiles.begin(), m_knownFiles.end(), aRelPath ),
                        m_knownFiles.end() );
}

#ifdef __EMSCRIPTEN__
void KiCadBridgeV1::SetEventHandler( emscripten::val aHandler )
{
    m_eventHandler = std::move( aHandler );
}

void KiCadBridgeV1::WriteFile( const std::string& aRelPath, const emscripten::val& aUint8Array )
{
    const auto vec = emscripten::convertJSArrayToNumberVector<uint8_t>( aUint8Array );
    WriteFileBytes( aRelPath, vec );
}

emscripten::val KiCadBridgeV1::ReadFile( const std::string& aRelPath ) const
{
    std::vector<uint8_t> bytes;
    if( !ReadFileBytes( aRelPath, bytes ) )
        return emscripten::val::null();

    emscripten::val ctor = emscripten::val::global( "Uint8Array" );
    emscripten::val out = ctor.new_( bytes.size() );
    emscripten::val view( emscripten::typed_memory_view( bytes.size(), bytes.data() ) );
    out.call<void>( "set", view );
    return out;
}

emscripten::val KiCadBridgeV1::ScreenToWorldMm( double aViewportX, double aViewportY ) const
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
    {
        if( auto* panel = frame->GetCanvas() )
        {
            if( auto* view = panel->GetView() )
            {
                VECTOR2D world = view->ToWorld( VECTOR2D( aViewportX, aViewportY ) );
                const double iuPerMm = ( m_kind == "pcb" || m_kind == "fp" ) ? 1e6 : 1e4;
                emscripten::val pt = emscripten::val::object();
                pt.set( "x", world.x / iuPerMm );
                pt.set( "y", world.y / iuPerMm );
                return pt;
            }
        }
    }
#endif
    (void) aViewportX;
    (void) aViewportY;
    return emscripten::val::null();
}
#endif

void KiCadBridgeV1::EmitEvent( const std::string& aEventName,
                               const std::string& aPayloadJson ) const
{
#ifdef __EMSCRIPTEN__
    if( !m_eventHandler.isNull() && !m_eventHandler.isUndefined() )
        m_eventHandler( aEventName, aPayloadJson );
#else
    (void) aEventName;
    (void) aPayloadJson;
#endif
}

EDA_DRAW_FRAME* KiCadBridgeV1::ActiveDrawFrame() const
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    return dynamic_cast<EDA_DRAW_FRAME*>( wxTheApp ? wxTheApp->GetTopWindow() : nullptr );
#else
    return nullptr;
#endif
}

SCH_EDIT_FRAME* KiCadBridgeV1::ActiveSchFrame() const
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    return dynamic_cast<SCH_EDIT_FRAME*>( ActiveDrawFrame() );
#else
    return nullptr;
#endif
}

PCB_EDIT_FRAME* KiCadBridgeV1::ActivePcbFrame() const
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    return dynamic_cast<PCB_EDIT_FRAME*>( ActiveDrawFrame() );
#else
    return nullptr;
#endif
}

void KiCadBridgeV1::HookListeners()
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    // Push property changes directly to JS without 400ms polling
    PROPERTY_MANAGER::Instance().RegisterListener(
        TYPE_HASH( EDA_ITEM ),
        [this]( INSPECTABLE*, PROPERTY_BASE*, COMMIT* )
        {
            EmitEvent( "propertiesChanged",
                       json{ { "context", json::parse( GetPropertiesJson( "selection" ) ) } }.dump() );
            EmitEvent( "dirtyChanged", json{ { "dirty", IsDirty() } }.dump() );
            EmitEvent( "historyChanged",
                       json{ { "canUndo", CanUndo() }, { "canRedo", CanRedo() } }.dump() );
        } );
#endif
}

void KiCadBridgeV1::UnhookListeners()
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    PROPERTY_MANAGER::Instance().UnregisterListeners( TYPE_HASH( EDA_ITEM ) );
#endif
}

bool KiCadBridgeV1::OpenDocument( const std::string& aEntryPath,
                                  const std::string& aKind,
                                  const std::string& aProjectManifestPath )
{
    m_busy = true;
    m_kind = aKind;
    m_entryPath = aEntryPath;
    (void) aProjectManifestPath;

    const std::string fullPath = SanitizeWorkPath( aEntryPath );
    bool ok = false;

#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( SCH_EDIT_FRAME* sch = ActiveSchFrame() )
    {
        ok = sch->OpenProjectFiles( { wxString::FromUTF8( fullPath ) } );
    }
    else if( PCB_EDIT_FRAME* pcb = ActivePcbFrame() )
    {
        ok = pcb->OpenProjectFiles( { wxString::FromUTF8( fullPath ) } );
    }
    if( ok )
    {
        SetChromeVisible( m_chromeVisible );
        HookListeners();
    }
#else
    ok = fs::exists( fullPath );
#endif

    m_busy = false;
    return ok;
}

void KiCadBridgeV1::CloseDocument()
{
    UnhookListeners();
    m_entryPath.clear();
}

bool KiCadBridgeV1::IsBusy() const
{
    return m_busy;
}

void KiCadBridgeV1::SetChromeVisible( bool aVisible )
{
    m_chromeVisible = aVisible;
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
    {
        if( wxMenuBar* mb = frame->GetMenuBar() )
            mb->Show( aVisible );

        // Hide all docked wxAUI panes (legacy toolbars, sidebars, status chrome)
        // leaving only the central GAL WebGL2 canvas full-bleed for our Web GUI.
        wxAuiManager& aui = frame->GetAuiManager();
        wxAuiPaneInfoArray& panes = aui.GetAllPanes();
        for( size_t i = 0; i < panes.GetCount(); ++i )
        {
            if( !panes[i].IsCenter() )
                panes[i].Show( aVisible );
        }
        aui.Update();
    }
#endif
}

void KiCadBridgeV1::AttachCanvas( const std::string& aCanvasId, int aWidth, int aHeight, double aDpr )
{
    m_canvasId = aCanvasId;
    ResizeViewport( aWidth, aHeight, aDpr );
}

void KiCadBridgeV1::ResizeViewport( int aWidth, int aHeight, double aDpr )
{
    (void) aDpr;
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
    {
        frame->SetClientSize( aWidth, aHeight );
        if( auto* panel = frame->GetCanvas() )
            panel->ForceRefresh();
    }
#else
    (void) aWidth;
    (void) aHeight;
#endif
}

void KiCadBridgeV1::ZoomBy( double aFactor )
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
    {
        if( auto* panel = frame->GetCanvas() )
        {
            if( auto* view = panel->GetView() )
            {
                view->SetScale( view->GetScale() * aFactor );
                panel->ForceRefresh();
            }
        }
    }
#else
    (void) aFactor;
#endif
}

void KiCadBridgeV1::ZoomFit()
{
    RunAction( "common.Control.zoomFitScreen" );
}

void KiCadBridgeV1::SetGrid( bool aVisible, double aStepMm )
{
    (void) aStepMm;
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
        frame->SetGridVisibility( aVisible );
#else
    (void) aVisible;
#endif
}

std::string KiCadBridgeV1::GetStatusJson() const
{
    json status = {
        { "coordinatesMm", nullptr },
        { "zoom", 1.0 },
        { "gridVisible", true },
        { "gridStepMm", 0.5 },
        { "hint", "" },
        { "activeTool", "select" },
    };

#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( PCB_EDIT_FRAME* pcb = ActivePcbFrame() )
    {
        status["activeLayerId"] = std::string( LSET::Name( pcb->GetActiveLayer() ).utf8_str() );
    }
#endif
    return status.dump();
}

std::string KiCadBridgeV1::GetSheetTreeJson() const
{
    json roots = json::array();
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( SCH_EDIT_FRAME* sch = ActiveSchFrame() )
    {
        SCHEMATIC& schematic = sch->Schematic();
        const SCH_SHEET_LIST sheets = schematic.Hierarchy();
        for( const SCH_SHEET_PATH& sp : sheets )
        {
            const std::string instancePath = std::string( sp.Path().utf8_str() );
            const std::string file = sp.LastScreen()
                ? std::string( sp.LastScreen()->GetFileName().utf8_str() )
                : std::string();
            roots.push_back( {
                { "instancePath", instancePath },
                { "parentInstancePath", sp.size() > 1 ? json( std::string( sp.Parent().Path().utf8_str() ) ) : json( nullptr ) },
                { "sheetUuid", sp.Last() ? sp.Last()->m_Uuid.AsString() : std::string() },
                { "name", sp.Last() ? std::string( sp.Last()->GetName().utf8_str() ) : std::string() },
                { "file", file },
                { "page", std::string( sp.GetPageNumber().utf8_str() ) },
                { "depth", static_cast<int>( sp.size() ) - 1 },
                { "children", json::array() },
            } );
        }
    }
#endif
    return roots.dump();
}

bool KiCadBridgeV1::EnterSheet( const std::string& aInstancePath )
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( SCH_EDIT_FRAME* sch = ActiveSchFrame() )
    {
        const SCH_SHEET_LIST sheets = sch->Schematic().Hierarchy();
        for( const SCH_SHEET_PATH& sp : sheets )
        {
            if( std::string( sp.Path().utf8_str() ) == aInstancePath )
            {
                sch->SetCurrentSheet( sp );
                sch->DisplayCurrentSheet();
                EmitEvent( "sheetChanged", json{
                    { "instancePath", aInstancePath },
                    { "file", std::string( sp.LastScreen()->GetFileName().utf8_str() ) }
                }.dump() );
                return true;
            }
        }
    }
#else
    (void) aInstancePath;
#endif
    return false;
}

void KiCadBridgeV1::Select( const std::string& aIdsJson )
{
    (void) aIdsJson;
    // Stage 1B: resolve KIIDs via SCHEMATIC::ResolveItem / BOARD::GetItem and push into SELECTION_TOOL
}

std::string KiCadBridgeV1::GetOutlineJson() const
{
    json items = json::array();
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( PCB_EDIT_FRAME* pcb = ActivePcbFrame() )
    {
        if( BOARD* board = pcb->GetBoard() )
        {
            for( FOOTPRINT* fp : board->Footprints() )
            {
                items.push_back( {
                    { "id", fp->m_Uuid.AsString() },
                    { "ref", std::string( fp->GetReference().utf8_str() ) },
                    { "value", std::string( fp->GetValue().utf8_str() ) },
                    { "kind", "footprint" },
                    { "selected", fp->IsSelected() },
                } );
            }
        }
    }
#endif
    return items.dump();
}

std::string KiCadBridgeV1::GetPropertiesJson( const std::string& aPreferredTarget ) const
{
    const std::string target = aPreferredTarget.empty() ? "document" : aPreferredTarget;
    json ctx = {
        { "target", target },
        { "title", m_entryPath },
        { "alternateTargets", json::array() },
        { "groups", json::array() },
    };

    // Stage 1B: enumerate PROPERTY_MANAGER::Instance().GetProperties(item->TypeHash()),
    // intersect common properties across multi-selection, detect mixed values, and serialize
    // typed PropertyField descriptors (string/number/unit/boolean/enum/color/footprint).
    return ctx.dump();
}

bool KiCadBridgeV1::SetPropertyJson( const std::string& aFieldId,
                                     const std::string& aValueJson,
                                     const std::string& aTarget )
{
    (void) aFieldId;
    (void) aValueJson;
    (void) aTarget;
    // Stage 1B: validate via PROPERTY_BASE::Writeable / PROPERTY_MANAGER::IsWriteableFor
    // and apply inside SCH_COMMIT / BOARD_COMMIT so native KiCad Undo/Redo & connectivity stay intact.
    return false;
}

std::string KiCadBridgeV1::GetToolParamsJson() const
{
    return "[]";
}

bool KiCadBridgeV1::SetToolParamJson( const std::string& aFieldId, const std::string& aValueJson )
{
    (void) aFieldId;
    (void) aValueJson;
    return false;
}

std::string KiCadBridgeV1::GetAppearanceJson() const
{
    const bool isBoard = ( m_kind == "pcb" || m_kind == "fp" );
    json state = {
        { "editorKind", m_kind.empty() ? "sch" : m_kind },
        { "supportsLayers", isBoard },
        { "supportsOpacity", isBoard },
        { "supportsNetsTab", m_kind == "pcb" },
        { "layers", json::array() },
        { "objects", json::array() },
        { "nets", json::array() },
    };

#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( PCB_EDIT_FRAME* pcb = ActivePcbFrame() )
    {
        if( BOARD* board = pcb->GetBoard() )
        {
            const LSET enabled = board->GetEnabledLayers();
            const LSET visible = board->GetVisibleLayers();
            const PCB_LAYER_ID active = pcb->GetActiveLayer();
            state["activeLayerId"] = std::string( LSET::Name( active ).utf8_str() );

            for( LSEQ seq = enabled.UIOrder(); seq; ++seq )
            {
                const PCB_LAYER_ID lid = *seq;
                state["layers"].push_back( {
                    { "id", std::string( LSET::Name( lid ).utf8_str() ) },
                    { "name", std::string( board->GetLayerName( lid ).utf8_str() ) },
                    { "color", "#81e1bf" },
                    { "visible", visible[lid] },
                    { "active", lid == active },
                } );
            }
        }
    }
#endif
    return state.dump();
}

void KiCadBridgeV1::SetLayerVisible( const std::string& aLayerId, bool aVisible )
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( PCB_EDIT_FRAME* pcb = ActivePcbFrame() )
    {
        if( BOARD* board = pcb->GetBoard() )
        {
            const PCB_LAYER_ID lid = board->GetLayerID( wxString::FromUTF8( aLayerId ) );
            if( lid != UNDEFINED_LAYER )
            {
                board->SetLayerVisibility( lid, aVisible );
                if( auto* panel = pcb->GetCanvas() )
                    panel->ForceRefresh();
            }
        }
    }
#else
    (void) aLayerId;
    (void) aVisible;
#endif
}

void KiCadBridgeV1::SetActiveLayer( const std::string& aLayerId )
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( PCB_EDIT_FRAME* pcb = ActivePcbFrame() )
    {
        if( BOARD* board = pcb->GetBoard() )
        {
            const PCB_LAYER_ID lid = board->GetLayerID( wxString::FromUTF8( aLayerId ) );
            if( lid != UNDEFINED_LAYER )
                pcb->SetActiveLayer( lid );
        }
    }
#else
    (void) aLayerId;
#endif
}

void KiCadBridgeV1::SetInactiveLayerMode( const std::string& aMode )
{
    (void) aMode;
}

void KiCadBridgeV1::SetObjectVisible( const std::string& aObjectId, bool aVisible )
{
    (void) aObjectId;
    (void) aVisible;
}

void KiCadBridgeV1::SetObjectOpacity( const std::string& aObjectId, int aOpacity )
{
    (void) aObjectId;
    (void) aOpacity;
}

void KiCadBridgeV1::SetNetAppearanceJson( const std::string& aNetName, const std::string& aPatchJson )
{
    (void) aNetName;
    (void) aPatchJson;
}

std::string KiCadBridgeV1::GetAvailableToolsJson() const
{
    return json::array( {
        { { "id", "select" }, { "label", "Select" }, { "shortcut", "Esc" }, { "icon", "select" }, { "group", "nav" } },
        { { "id", "pan" }, { "label", "Pan" }, { "shortcut", "H" }, { "icon", "pan" }, { "group", "nav" } },
        { { "id", "line" }, { "label", m_kind == "pcb" ? "Route Track" : "Draw Wire" }, { "shortcut", m_kind == "pcb" ? "X" : "W" }, { "icon", "route" }, { "group", "edit" } },
        { { "id", "place" }, { "label", m_kind == "pcb" ? "Place Footprint" : "Place Symbol" }, { "shortcut", "A" }, { "icon", "chip" }, { "group", "edit" } },
        { { "id", "measure" }, { "label", "Measure" }, { "shortcut", "Ctrl+Shift+M" }, { "icon", "measure" }, { "group", "inspect" } },
    } ).dump();
}

void KiCadBridgeV1::SetTool( const std::string& aToolId )
{
    const std::string action = MapToolIdToKiCadAction( m_kind, aToolId );
    if( !action.empty() )
        RunAction( action );
}

void KiCadBridgeV1::CancelTool()
{
    RunAction( "common.Interactive.cancel" );
}

bool KiCadBridgeV1::RunAction( const std::string& aActionId )
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
    {
        if( TOOL_MANAGER* tm = frame->GetToolManager() )
            return tm->RunAction( aActionId );
    }
#else
    (void) aActionId;
#endif
    return false;
}

bool KiCadBridgeV1::PlaceSymbolJson( const std::string& aPayloadJson,
                                     double aXMm,
                                     double aYMm,
                                     bool aHasPos )
{
    (void) aPayloadJson;
    (void) aXMm;
    (void) aYMm;
    (void) aHasPos;
    return false;
}

bool KiCadBridgeV1::PlaceFootprintJson( const std::string& aPayloadJson,
                                        double aXMm,
                                        double aYMm,
                                        bool aHasPos )
{
    (void) aPayloadJson;
    (void) aXMm;
    (void) aYMm;
    (void) aHasPos;
    return false;
}

std::string KiCadBridgeV1::GetNetsJson() const
{
    return "[]";
}

void KiCadBridgeV1::HighlightNet( const std::string& aNetName, bool aClear )
{
    (void) aNetName;
    (void) aClear;
}

std::string KiCadBridgeV1::RunERCJson()
{
    return "[]";
}

std::string KiCadBridgeV1::RunDRCJson()
{
    return "[]";
}

std::string KiCadBridgeV1::GetMarkersJson() const
{
    return "[]";
}

void KiCadBridgeV1::FocusMarker( const std::string& aMarkerId )
{
    (void) aMarkerId;
}

std::string KiCadBridgeV1::ExportNetlist() const
{
    return {};
}

bool KiCadBridgeV1::IsDirty() const
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
        return frame->IsContentModified();
#endif
    return false;
}

bool KiCadBridgeV1::CanUndo() const
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
        return frame->GetScreen() && frame->GetScreen()->GetUndoCommandCount() > 0;
#endif
    return false;
}

bool KiCadBridgeV1::CanRedo() const
{
#ifdef KICAD_WEB_BUILD_WITH_KICAD
    if( EDA_DRAW_FRAME* frame = ActiveDrawFrame() )
        return frame->GetScreen() && frame->GetScreen()->GetRedoCommandCount() > 0;
#endif
    return false;
}

bool KiCadBridgeV1::Undo()
{
    return RunAction( "common.Interactive.undo" );
}

bool KiCadBridgeV1::Redo()
{
    return RunAction( "common.Interactive.redo" );
}

std::string KiCadBridgeV1::SaveModifiedPathsJson()
{
    RunAction( "common.Control.save" );
    json modified = json::array();
    if( !m_entryPath.empty() )
        modified.push_back( m_entryPath );
    return modified.dump();
}

std::string KiCadBridgeV1::GetPcb3dSceneJson() const
{
    return "null";
}

bool KiCadBridgeV1::MoveItemsJson( const std::string& aMovesJson )
{
    (void) aMovesJson;
    return false;
}

bool KiCadBridgeV1::TransformFootprintsJson( const std::string& aOpsJson )
{
    (void) aOpsJson;
    return false;
}

bool KiCadBridgeV1::AlignFootprintsJson( const std::string& aParamsJson )
{
    (void) aParamsJson;
    return false;
}

bool KiCadBridgeV1::SetModelTransformJson( const std::string& aUpdateJson )
{
    (void) aUpdateJson;
    return false;
}

} // namespace kicad_web

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_BINDINGS( kicad_web_bridge_v1 )
{
    using namespace emscripten;
    using kicad_web::KiCadBridgeV1;

    class_<KiCadBridgeV1>( "KiCadBridgeV1" )
        .constructor<>()
        .property( "bridgeVersion", &KiCadBridgeV1::GetBridgeVersion )
        .function( "setEventHandler", &KiCadBridgeV1::SetEventHandler )
        .function( "writeFile", &KiCadBridgeV1::WriteFile )
        .function( "readFile", &KiCadBridgeV1::ReadFile )
        .function( "deleteFile", &KiCadBridgeV1::DeleteFile )
        .function( "openDocument", &KiCadBridgeV1::OpenDocument )
        .function( "closeDocument", &KiCadBridgeV1::CloseDocument )
        .function( "isBusy", &KiCadBridgeV1::IsBusy )
        .function( "setChromeVisible", &KiCadBridgeV1::SetChromeVisible )
        .function( "attachCanvas", &KiCadBridgeV1::AttachCanvas )
        .function( "resizeViewport", &KiCadBridgeV1::ResizeViewport )
        .function( "screenToWorldMm", &KiCadBridgeV1::ScreenToWorldMm )
        .function( "zoomBy", &KiCadBridgeV1::ZoomBy )
        .function( "zoomFit", &KiCadBridgeV1::ZoomFit )
        .function( "setGrid", &KiCadBridgeV1::SetGrid )
        .function( "getStatusJson", &KiCadBridgeV1::GetStatusJson )
        .function( "getSheetTreeJson", &KiCadBridgeV1::GetSheetTreeJson )
        .function( "enterSheet", &KiCadBridgeV1::EnterSheet )
        .function( "select", &KiCadBridgeV1::Select )
        .function( "getOutlineJson", &KiCadBridgeV1::GetOutlineJson )
        .function( "getPropertiesJson", &KiCadBridgeV1::GetPropertiesJson )
        .function( "setPropertyJson", &KiCadBridgeV1::SetPropertyJson )
        .function( "getToolParamsJson", &KiCadBridgeV1::GetToolParamsJson )
        .function( "setToolParamJson", &KiCadBridgeV1::SetToolParamJson )
        .function( "getAppearanceJson", &KiCadBridgeV1::GetAppearanceJson )
        .function( "setLayerVisible", &KiCadBridgeV1::SetLayerVisible )
        .function( "setActiveLayer", &KiCadBridgeV1::SetActiveLayer )
        .function( "setInactiveLayerMode", &KiCadBridgeV1::SetInactiveLayerMode )
        .function( "setObjectVisible", &KiCadBridgeV1::SetObjectVisible )
        .function( "setObjectOpacity", &KiCadBridgeV1::SetObjectOpacity )
        .function( "setNetAppearanceJson", &KiCadBridgeV1::SetNetAppearanceJson )
        .function( "getAvailableToolsJson", &KiCadBridgeV1::GetAvailableToolsJson )
        .function( "setTool", &KiCadBridgeV1::SetTool )
        .function( "cancelTool", &KiCadBridgeV1::CancelTool )
        .function( "runAction", &KiCadBridgeV1::RunAction )
        .function( "placeSymbolJson", &KiCadBridgeV1::PlaceSymbolJson )
        .function( "placeFootprintJson", &KiCadBridgeV1::PlaceFootprintJson )
        .function( "getNetsJson", &KiCadBridgeV1::GetNetsJson )
        .function( "highlightNet", &KiCadBridgeV1::HighlightNet )
        .function( "runERCJson", &KiCadBridgeV1::RunERCJson )
        .function( "runDRCJson", &KiCadBridgeV1::RunDRCJson )
        .function( "getMarkersJson", &KiCadBridgeV1::GetMarkersJson )
        .function( "focusMarker", &KiCadBridgeV1::FocusMarker )
        .function( "exportNetlist", &KiCadBridgeV1::ExportNetlist )
        .function( "isDirty", &KiCadBridgeV1::IsDirty )
        .function( "canUndo", &KiCadBridgeV1::CanUndo )
        .function( "canRedo", &KiCadBridgeV1::CanRedo )
        .function( "undo", &KiCadBridgeV1::Undo )
        .function( "redo", &KiCadBridgeV1::Redo )
        .function( "saveModifiedPathsJson", &KiCadBridgeV1::SaveModifiedPathsJson )
        .function( "getPcb3dSceneJson", &KiCadBridgeV1::GetPcb3dSceneJson )
        .function( "moveItemsJson", &KiCadBridgeV1::MoveItemsJson )
        .function( "transformFootprintsJson", &KiCadBridgeV1::TransformFootprintsJson )
        .function( "alignFootprintsJson", &KiCadBridgeV1::AlignFootprintsJson )
        .function( "setModelTransformJson", &KiCadBridgeV1::SetModelTransformJson );
}
#endif
