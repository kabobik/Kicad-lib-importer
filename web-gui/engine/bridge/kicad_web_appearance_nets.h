/*
 * This program source code file is part of KiCad Web GUI (GPLv3+).
 *
 * Shared C++20 Appearance, Nets, ERC/DRC, Marker Focus, Cross-Probe ID Mapping,
 * and Screen-to-World bridge helpers for KiCad WebAssembly editors
 * (PCB_EDIT_FRAME, FOOTPRINT_EDIT_FRAME, SCH_EDIT_FRAME, SYMBOL_EDIT_FRAME).
 *
 * Licensed under the GNU General Public License version 3 or later.
 */

#ifndef KICAD_WEB_APPEARANCE_NETS_H
#define KICAD_WEB_APPEARANCE_NETS_H

#include <algorithm>
#include <cctype>
#include <cmath>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>
#include <wx/string.h>

#include <base_units.h>
#include <class_draw_panel_gal.h>
#include <eda_draw_frame.h>
#include <eda_item.h>
#include <frame_type.h>
#include <gal/color4d.h>
#include <gal/graphics_abstraction_layer.h>
#include <gal/painter.h>
#include <kiid.h>
#include <layer_ids.h>
#include <progress_reporter.h>
#include <settings/color_settings.h>
#include <tool/selection.h>
#include <tool/selection_tool.h>
#include <tool/tool_manager.h>
#include <view/view.h>
#include <view/view_controls.h>

#ifdef KICAD_WEB_ENABLE_PCB
#include <board.h>
#include <board_design_settings.h>
#include <drc/drc_engine.h>
#include <drc/drc_item.h>
#include <footprint.h>
#include <footprint_edit_frame.h>
#include <netclass.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_base_edit_frame.h>
#include <pcb_display_options.h>
#include <pcb_draw_panel_gal.h>
#include <pcb_edit_frame.h>
#include <pcb_marker.h>
#include <pcb_painter.h>
#include <pcb_track.h>
#include <pcbnew_settings.h>
#include <tools/drc_tool.h>
#include <tools/pcb_actions.h>
#include <tools/pcb_selection_tool.h>
#include <widgets/appearance_controls.h>
#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH
#include <connection_graph.h>
#include <eeschema_settings.h>
#include <erc/erc.h>
#include <erc/erc_item.h>
#include <kiface_ids.h>
#include <kiway.h>
#include <project.h>
#include <sch_base_frame.h>
#include <sch_draw_panel.h>
#include <sch_edit_frame.h>
#include <sch_marker.h>
#include <sch_render_settings.h>
#include <sch_screen.h>
#include <sch_sheet_path.h>
#include <schematic.h>
#include <symbol_editor/symbol_editor_settings.h>
#include <tools/sch_actions.h>
#include <tools/sch_selection_tool.h>
#endif // KICAD_WEB_ENABLE_SCH

namespace kicad_web_appearance
{

using json = nlohmann::json;

inline std::string ToUtf8( const wxString& aStr )
{
    const wxScopedCharBuffer buf = aStr.ToUTF8();
    return buf ? std::string( buf.data(), buf.length() ) : std::string();
}

inline double Round4( double aVal )
{
    return std::round( aVal * 10000.0 ) / 10000.0;
}

inline std::string StripWorkRoot( const std::string& aPath )
{
    static constexpr const char kWorkRoot[] = "/home/kicad/documents/kicad/10.0/projects/work/";
    static constexpr size_t     kWorkRootLen = sizeof( kWorkRoot ) - 1;

    if( aPath.compare( 0, kWorkRootLen, kWorkRoot ) == 0 )
        return aPath.substr( kWorkRootLen );

    return aPath;
}

inline std::string ColorToHex7( const KIGFX::COLOR4D& aColor )
{
    std::string hex = ToUtf8( aColor.ToHexString() );

    if( hex.size() >= 7 && hex[0] == '#' )
        hex.resize( 7 );
    else if( hex.size() != 7 || hex[0] != '#' )
        return "#888888";

    for( char& ch : hex )
        ch = static_cast<char>( std::tolower( static_cast<unsigned char>( ch ) ) );

    return hex;
}

inline std::string FallbackNetColor( int aNetCode )
{
    static constexpr const char* kPalette[6] = {
        "#e17e73", "#81e1bf", "#76b2e5", "#e7b879", "#baa2eb", "#9cd48e",
    };

    const size_t idx = static_cast<size_t>( aNetCode >= 0 ? aNetCode : 0 ) % 6;
    return kPalette[idx];
}

class WebNullProgressReporter : public PROGRESS_REPORTER
{
public:
    void SetNumPhases( int ) override {}
    void AddPhases( int ) override {}
    void BeginPhase( int ) override {}
    void AdvancePhase() override {}
    void AdvancePhase( const wxString& ) override {}
    void Report( const wxString& ) override {}
    void SetCurrentProgress( double ) override {}
    void SetMaxProgress( int ) override {}
    void AdvanceProgress() override {}
    bool KeepRefreshing( bool = false ) override { return true; }
    void SetTitle( const wxString& ) override {}
    bool IsCancelled() const override { return false; }
};

inline std::string ScreenToWorldMmJson( EDA_DRAW_FRAME* aFrame, double aVx, double aVy, double aIuPerMm )
{
    if( !aFrame || aIuPerMm <= 0.0 )
        return "";

    auto* canvas = aFrame->GetCanvas();
    if( !canvas )
        return "";

    KIGFX::VIEW* view = canvas->GetView();
    if( !view )
        return "";

    const VECTOR2D world = view->ToWorld( VECTOR2D( aVx, aVy ), true );
    return json{
        { "x", Round4( world.x / aIuPerMm ) },
        { "y", Round4( world.y / aIuPerMm ) },
    }.dump();
}

#ifdef KICAD_WEB_ENABLE_PCB

inline KIGFX::PCB_RENDER_SETTINGS* GetPcbRenderSettings( PCB_BASE_EDIT_FRAME* aFrame )
{
    if( !aFrame )
        return nullptr;

    auto* canvas = aFrame->GetCanvas();
    if( !canvas )
        return nullptr;

    KIGFX::VIEW* view = canvas->GetView();
    if( !view || !view->GetPainter() )
        return nullptr;

    return static_cast<KIGFX::PCB_RENDER_SETTINGS*>( view->GetPainter()->GetSettings() );
}

inline std::string GetPcbAppearanceJson( PCB_BASE_EDIT_FRAME* aFrame )
{
    if( !aFrame || !aFrame->GetBoard() )
        return "";

    BOARD*                       board = aFrame->GetBoard();
    const bool                   isFp = aFrame->IsType( FRAME_FOOTPRINT_EDITOR );
    COLOR_SETTINGS*              colors = aFrame->GetColorSettings();
    const PCB_DISPLAY_OPTIONS&   opts = aFrame->GetDisplayOptions();
    KIGFX::VIEW*                 view = aFrame->GetCanvas() ? aFrame->GetCanvas()->GetView() : nullptr;
    KIGFX::PCB_RENDER_SETTINGS*  rs = GetPcbRenderSettings( aFrame );
    const PCB_LAYER_ID           activeLayer = aFrame->GetActiveLayer();

    std::string inactiveMode = "normal";
    switch( opts.m_ContrastModeDisplay )
    {
    case HIGH_CONTRAST_MODE::DIMMED: inactiveMode = "dim"; break;
    case HIGH_CONTRAST_MODE::HIDDEN: inactiveMode = "hide"; break;
    default:                         inactiveMode = "normal"; break;
    }

    json layers = json::array();
    for( PCB_LAYER_ID layer : board->GetEnabledLayers().UIOrder() )
    {
        const bool layerVis = isFp ? ( view ? view->IsLayerVisible( layer ) : true )
                                   : board->IsLayerVisible( layer );
        layers.push_back( {
            { "id", ToUtf8( BOARD::GetStandardLayerName( layer ) ) },
            { "name", ToUtf8( board->GetLayerName( layer ) ) },
            { "color", colors ? ColorToHex7( colors->GetColor( layer ) ) : std::string( "#888888" ) },
            { "visible", layerVis },
            { "active", layer == activeLayer },
        } );
    }

    auto opacityPct = []( double aOp ) -> int
    {
        return static_cast<int>( std::lround( std::clamp( aOp, 0.0, 1.0 ) * 100.0 ) );
    };

    json objects = json::array();
    if( isFp )
    {
        auto fpLayerVis = [&]( GAL_LAYER_ID aGalLayer ) -> bool
        {
            return view ? view->IsLayerVisible( aGalLayer ) : true;
        };

        objects.push_back( {
            { "id", "pads" },
            { "label", "Pads" },
            { "visible", fpLayerVis( LAYER_PADS ) },
            { "opacity", opacityPct( opts.m_PadOpacity ) },
        } );
        objects.push_back( { { "id", "references" }, { "label", "References" }, { "visible", fpLayerVis( LAYER_FP_REFERENCES ) } } );
        objects.push_back( { { "id", "values" }, { "label", "Values" }, { "visible", fpLayerVis( LAYER_FP_VALUES ) } } );
        objects.push_back( { { "id", "footprintText" }, { "label", "Footprint Text" }, { "visible", fpLayerVis( LAYER_FP_TEXT ) } } );
        objects.push_back( { { "id", "grid" }, { "label", "Grid" }, { "visible", aFrame->IsGridVisible() } } );
    }
    else
    {
        bool ratsVis = board->IsElementVisible( LAYER_RATSNEST );
        if( PCBNEW_SETTINGS* cfg = aFrame->GetPcbNewSettings() )
            ratsVis = cfg->m_Display.m_ShowGlobalRatsnest;

        objects.push_back( {
            { "id", "tracks" },
            { "label", "Tracks" },
            { "visible", board->IsElementVisible( LAYER_TRACKS ) },
            { "opacity", opacityPct( opts.m_TrackOpacity ) },
        } );
        objects.push_back( {
            { "id", "vias" },
            { "label", "Vias" },
            { "visible", board->IsElementVisible( LAYER_VIAS ) },
            { "opacity", opacityPct( opts.m_ViaOpacity ) },
        } );
        objects.push_back( {
            { "id", "pads" },
            { "label", "Pads" },
            { "visible", board->IsElementVisible( LAYER_PADS ) },
            { "opacity", opacityPct( opts.m_PadOpacity ) },
        } );
        objects.push_back( {
            { "id", "zones" },
            { "label", "Zones" },
            { "visible", board->IsElementVisible( LAYER_ZONES ) },
            { "opacity", opacityPct( opts.m_ZoneOpacity ) },
        } );
        objects.push_back( { { "id", "references" }, { "label", "References" }, { "visible", board->IsElementVisible( LAYER_FP_REFERENCES ) } } );
        objects.push_back( { { "id", "values" }, { "label", "Values" }, { "visible", board->IsElementVisible( LAYER_FP_VALUES ) } } );
        objects.push_back( { { "id", "footprintText" }, { "label", "Footprint Text" }, { "visible", board->IsElementVisible( LAYER_FP_TEXT ) } } );
        objects.push_back( { { "id", "ratsnest" }, { "label", "Ratsnest" }, { "visible", ratsVis } } );
        objects.push_back( { { "id", "grid" }, { "label", "Grid" }, { "visible", aFrame->IsGridVisible() } } );
    }

    json nets = json::array();
    if( !isFp )
    {
        for( const auto& [wxName, netItem] : board->GetNetInfo().NetsByName() )
        {
            if( !netItem )
                continue;

            const int netCode = netItem->GetNetCode();
            if( netCode <= 0 || wxName.StartsWith( wxT( "unconnected-(" ) ) )
                continue;

            std::string colorHex;
            if( rs )
            {
                const auto& netColors = rs->GetNetColorMap();
                auto        it = netColors.find( netCode );
                if( it != netColors.end() && it->second != KIGFX::COLOR4D::UNSPECIFIED )
                    colorHex = ColorToHex7( it->second );
            }
            if( colorHex.empty() )
                colorHex = FallbackNetColor( netCode );

            const bool ratsnestVisible = !rs || rs->GetHiddenNets().count( netCode ) == 0;

            nets.push_back( {
                { "name", ToUtf8( wxName ) },
                { "color", colorHex },
                { "ratsnestVisible", ratsnestVisible },
            } );
        }
    }

    return json{
        { "editorKind", isFp ? "fp" : "pcb" },
        { "supportsLayers", true },
        { "supportsOpacity", true },
        { "supportsNetsTab", !isFp },
        { "activeLayerId", ToUtf8( BOARD::GetStandardLayerName( activeLayer ) ) },
        { "inactiveLayerMode", inactiveMode },
        { "layers", std::move( layers ) },
        { "objects", std::move( objects ) },
        { "nets", std::move( nets ) },
    }.dump();
}

inline bool SetPcbInactiveLayerMode( PCB_BASE_EDIT_FRAME* aFrame, const std::string& aMode )
{
    if( !aFrame || !aFrame->GetBoard() || !aFrame->GetCanvas() || !aFrame->GetCanvas()->GetView() )
        return false;

    HIGH_CONTRAST_MODE mode;
    if( aMode == "normal" )
        mode = HIGH_CONTRAST_MODE::NORMAL;
    else if( aMode == "dim" )
        mode = HIGH_CONTRAST_MODE::DIMMED;
    else if( aMode == "hide" )
        mode = HIGH_CONTRAST_MODE::HIDDEN;
    else
        return false;

    PCB_DISPLAY_OPTIONS opts = aFrame->GetDisplayOptions();
    opts.m_ContrastModeDisplay = mode;
    aFrame->SetDisplayOptions( opts, true );
    return true;
}

inline bool IsValidPcbObjectId( PCB_BASE_EDIT_FRAME* aFrame, const std::string& aObjectId )
{
    if( !aFrame )
        return false;

    if( aFrame->IsType( FRAME_FOOTPRINT_EDITOR ) )
    {
        return aObjectId == "pads" || aObjectId == "references" || aObjectId == "values"
               || aObjectId == "footprintText" || aObjectId == "grid";
    }

    return aObjectId == "tracks" || aObjectId == "vias" || aObjectId == "pads"
           || aObjectId == "zones" || aObjectId == "references" || aObjectId == "values"
           || aObjectId == "footprintText" || aObjectId == "ratsnest" || aObjectId == "grid";
}

inline bool SetPcbObjectVisible( PCB_BASE_EDIT_FRAME* aFrame, const std::string& aObjectId, bool aVisible )
{
    if( !aFrame || !aFrame->GetBoard() || !IsValidPcbObjectId( aFrame, aObjectId ) )
        return false;

    BOARD*               board = aFrame->GetBoard();
    const bool           isFp = aFrame->IsType( FRAME_FOOTPRINT_EDITOR );
    PCB_DRAW_PANEL_GAL*  canvas = aFrame->GetCanvas();
    KIGFX::VIEW*         view = canvas ? canvas->GetView() : nullptr;

    if( aObjectId == "grid" )
    {
        if( isFp )
            aFrame->PCB_BASE_FRAME::SetGridVisibility( aVisible );
        else
            aFrame->SetGridVisibility( aVisible );
        if( view )
            view->MarkTargetDirty( KIGFX::TARGET_NONCACHED );
        if( canvas )
            canvas->Refresh();
        return true;
    }

    if( aObjectId == "ratsnest" )
    {
        if( !aFrame->IsType( FRAME_PCB_EDITOR ) )
            return false;

        if( PCBNEW_SETTINGS* cfg = aFrame->GetPcbNewSettings() )
            cfg->m_Display.m_ShowGlobalRatsnest = aVisible;

        board->SetElementVisibility( LAYER_RATSNEST, aVisible );
        aFrame->SetObjectVisible( LAYER_RATSNEST, aVisible );

        if( view )
        {
            view->MarkTargetDirty( KIGFX::TARGET_NONCACHED );
            view->SetLayerVisible( LAYER_RATSNEST, true );
        }

        aFrame->OnDisplayOptionsChanged();

        if( canvas )
        {
            canvas->RedrawRatsnest();
            canvas->Refresh();
        }
        return true;
    }

    GAL_LAYER_ID galLayer = GAL_LAYER_ID_START;
    if( aObjectId == "tracks" )
        galLayer = LAYER_TRACKS;
    else if( aObjectId == "vias" )
        galLayer = LAYER_VIAS;
    else if( aObjectId == "pads" )
        galLayer = LAYER_PADS;
    else if( aObjectId == "zones" )
        galLayer = LAYER_ZONES;
    else if( aObjectId == "references" )
        galLayer = LAYER_FP_REFERENCES;
    else if( aObjectId == "values" )
        galLayer = LAYER_FP_VALUES;
    else if( aObjectId == "footprintText" )
        galLayer = LAYER_FP_TEXT;
    else
        return false;

    auto applyLayerVis = [&]( GAL_LAYER_ID aLayer, bool aVis )
    {
        if( !isFp )
        {
            board->SetElementVisibility( aLayer, aVis );
            aFrame->SetObjectVisible( aLayer, aVis );
        }
        if( view )
            view->SetLayerVisible( aLayer, aVis );
    };

    applyLayerVis( galLayer, aVisible );

    if( galLayer == LAYER_FP_TEXT )
    {
        applyLayerVis( LAYER_FP_REFERENCES, aVisible );
        applyLayerVis( LAYER_FP_VALUES, aVisible );
    }
    else if( ( galLayer == LAYER_FP_REFERENCES || galLayer == LAYER_FP_VALUES ) && aVisible )
    {
        applyLayerVis( LAYER_FP_TEXT, true );
    }

    if( view )
        view->MarkTargetDirty( KIGFX::TARGET_NONCACHED );
    if( canvas )
        canvas->Refresh();

    return true;
}

inline bool SetPcbObjectOpacity( PCB_BASE_EDIT_FRAME* aFrame, const std::string& aObjectId, int aOpacity )
{
    if( !aFrame || !aFrame->GetBoard() || !aFrame->GetCanvas() || !aFrame->GetCanvas()->GetView() )
        return false;

    if( aFrame->IsType( FRAME_FOOTPRINT_EDITOR ) && aObjectId != "pads" )
        return false;

    const double        op = std::clamp( aOpacity, 0, 100 ) / 100.0;
    PCB_DISPLAY_OPTIONS opts = aFrame->GetDisplayOptions();

    if( aObjectId == "tracks" )
        opts.m_TrackOpacity = op;
    else if( aObjectId == "vias" )
        opts.m_ViaOpacity = op;
    else if( aObjectId == "pads" )
        opts.m_PadOpacity = op;
    else if( aObjectId == "zones" )
        opts.m_ZoneOpacity = op;
    else
        return false;

    aFrame->SetDisplayOptions( opts, true );
    return true;
}

inline bool SetPcbNetAppearance( PCB_EDIT_FRAME* aFrame, const std::string& aNetName, const std::string& aPatchJson )
{
    if( !aFrame || !aFrame->GetBoard() || aNetName.empty() )
        return false;

    BOARD*        board = aFrame->GetBoard();
    NETINFO_ITEM* net = board->FindNet( wxString::FromUTF8( aNetName.c_str(), aNetName.size() ) );
    if( !net || net->GetNetCode() <= 0 )
        return false;

    const json patch = json::parse( aPatchJson, nullptr, /*allow_exceptions*/ false );
    if( patch.is_discarded() || !patch.is_object() )
        return false;

    const int                    netCode = net->GetNetCode();
    KIGFX::PCB_RENDER_SETTINGS*  rs = GetPcbRenderSettings( aFrame );

    if( patch.contains( "ratsnestVisible" ) && patch["ratsnestVisible"].is_boolean() )
    {
        const bool vis = patch["ratsnestVisible"].get<bool>();
        if( TOOL_MANAGER* tm = aFrame->GetToolManager() )
            tm->RunAction( vis ? PCB_ACTIONS::showNetInRatsnest : PCB_ACTIONS::hideNetInRatsnest, netCode );

        if( rs )
        {
            if( vis )
                rs->GetHiddenNets().erase( netCode );
            else
                rs->GetHiddenNets().insert( netCode );
        }
    }

    if( rs && patch.contains( "color" ) && patch["color"].is_string() )
    {
        const std::string colorStr = patch["color"].get<std::string>();
        if( colorStr.empty() )
        {
            rs->GetNetColorMap().erase( netCode );
        }
        else
        {
            KIGFX::COLOR4D c;
            if( c.SetFromHexString( wxString::FromUTF8( colorStr.c_str(), colorStr.size() ) ) )
                rs->GetNetColorMap()[netCode] = c;
        }
    }

    if( PCB_DRAW_PANEL_GAL* canvas = aFrame->GetCanvas() )
    {
        if( KIGFX::VIEW* view = canvas->GetView() )
            view->UpdateAllLayersColor();
        canvas->RedrawRatsnest();
        canvas->Refresh();
    }

    return true;
}

inline std::string GetPcbNetsJson( PCB_EDIT_FRAME* aFrame )
{
    if( !aFrame || !aFrame->GetBoard() )
        return "[]";

    BOARD* board = aFrame->GetBoard();

    struct NetAgg
    {
        std::string       name;
        std::string       netClass = "Default";
        double            trackLengthMm = 0.0;
        int               viaCount = 0;
        int               padCount = 0;
        std::vector<json> pins;
    };

    std::map<int, NetAgg> byCode;

    for( const auto& [code, net] : board->GetNetInfo().NetsByNetcode() )
    {
        if( !net || code <= 0 )
            continue;

        const wxString wname = net->GetNetname();
        if( wname.StartsWith( wxT( "unconnected-(" ) ) )
            continue;

        NetAgg agg;
        agg.name = ToUtf8( wname );
        if( NETCLASS* nc = net->GetNetClass() )
        {
            const std::string ncName = ToUtf8( nc->GetHumanReadableName() );
            if( !ncName.empty() )
                agg.netClass = ncName;
        }

        byCode.emplace( code, std::move( agg ) );
    }

    for( PCB_TRACK* t : board->Tracks() )
    {
        if( !t )
            continue;

        auto it = byCode.find( t->GetNetCode() );
        if( it == byCode.end() )
            continue;

        if( t->Type() == PCB_VIA_T )
            it->second.viaCount++;
        else if( t->Type() == PCB_TRACE_T || t->Type() == PCB_ARC_T )
            it->second.trackLengthMm += t->GetLength() / PCB_IU_PER_MM;
    }

    for( FOOTPRINT* fp : board->Footprints() )
    {
        if( !fp )
            continue;

        const std::string fpId = ToUtf8( fp->m_Uuid.AsString() );
        const std::string ref = ToUtf8( fp->GetReference() );
        const std::string sheetPath = StripWorkRoot( ToUtf8( fp->GetSheetfile() ) );
        const std::string sheetName = ToUtf8( fp->GetSheetname() );

        for( PAD* pad : fp->Pads() )
        {
            if( !pad )
                continue;

            auto it = byCode.find( pad->GetNetCode() );
            if( it == byCode.end() )
                continue;

            it->second.padCount++;

            json pinRef = {
                { "sheetPath", sheetPath },
                { "sheetName", sheetName.empty() ? sheetPath : sheetName },
                { "itemId", fpId },
                { "ref", ref },
                { "pinNumber", ToUtf8( pad->GetNumber() ) },
            };

            const std::string sig = ToUtf8( pad->GetPinFunction() );
            if( !sig.empty() )
                pinRef["signal"] = sig;

            it->second.pins.push_back( std::move( pinRef ) );
        }
    }

    std::vector<const NetAgg*> ordered;
    ordered.reserve( byCode.size() );
    for( const auto& [code, agg] : byCode )
        ordered.push_back( &agg );

    std::sort( ordered.begin(), ordered.end(),
               []( const NetAgg* a, const NetAgg* b ) { return a->name < b->name; } );

    json out = json::array();
    for( const NetAgg* agg : ordered )
    {
        out.push_back( {
            { "name", agg->name },
            { "netClass", agg->netClass },
            { "trackLengthMm", Round4( agg->trackLengthMm ) },
            { "viaCount", agg->viaCount },
            { "padCount", agg->padCount },
            { "pins", agg->pins },
        } );
    }

    return out.dump();
}

inline bool HighlightPcbNet( PCB_EDIT_FRAME* aFrame, const std::string& aNetName )
{
    if( !aFrame || !aFrame->GetBoard() )
        return false;

    BOARD*                      board = aFrame->GetBoard();
    KIGFX::PCB_RENDER_SETTINGS* rs = GetPcbRenderSettings( aFrame );

    if( aNetName.empty() )
    {
        if( rs )
            rs->SetHighlight( false );
        board->HighLightOFF();
    }
    else
    {
        NETINFO_ITEM* net = board->FindNet( wxString::FromUTF8( aNetName.c_str(), aNetName.size() ) );
        if( !net )
        {
            if( rs )
                rs->SetHighlight( false );
            board->HighLightOFF();
        }
        else
        {
            const int code = net->GetNetCode();
            board->SetHighLightNet( code );
            if( rs )
                rs->SetHighlight( true, code );
            board->HighLightON();
        }
    }

    if( PCB_DRAW_PANEL_GAL* canvas = aFrame->GetCanvas() )
    {
        if( KIGFX::VIEW* view = canvas->GetView() )
            view->UpdateAllLayersColor();
        canvas->Refresh();
    }

    return true;
}

inline std::string ResolvePcbToSchCrossProbeIdsJson( PCB_EDIT_FRAME* aFrame, const std::string& aItemIdsJson )
{
    const json parsed = json::parse( aItemIdsJson, nullptr, /*allow_exceptions*/ false );
    if( parsed.is_discarded() || !parsed.is_array() )
        return "[]";

    if( !aFrame || !aFrame->GetBoard() )
        return parsed.dump();

    BOARD*                   board = aFrame->GetBoard();
    json                     out = json::array();
    std::set<std::string>    seen;

    auto pushUnique = [&]( const std::string& aId )
    {
        if( !aId.empty() && seen.insert( aId ).second )
            out.push_back( aId );
    };

    for( const json& entry : parsed )
    {
        if( !entry.is_string() )
            continue;

        const std::string idStr = entry.get<std::string>();
        const KIID        kid( wxString::FromUTF8( idStr.c_str(), idStr.size() ) );
        BOARD_ITEM*       item = board->ResolveItem( kid, /*aAllowNullptrReturn*/ true );

        if( item )
        {
            FOOTPRINT* fp = ( item->Type() == PCB_FOOTPRINT_T )
                            ? static_cast<FOOTPRINT*>( item )
                            : item->GetParentFootprint();

            if( fp && !fp->GetPath().empty() )
            {
                pushUnique( ToUtf8( fp->GetPath().back().AsString() ) );
                continue;
            }
        }

        pushUnique( idStr );
    }

    return out.dump();
}

inline std::string ResolveBoardSelectIdsJson( PCB_BASE_EDIT_FRAME* aFrame, const std::string& aIdsJson )
{
    const json parsed = json::parse( aIdsJson, nullptr, /*allow_exceptions*/ false );
    if( parsed.is_discarded() || !parsed.is_array() )
        return "[]";

    if( !aFrame || !aFrame->GetBoard() )
        return parsed.dump();

    BOARD*                board = aFrame->GetBoard();
    json                  out = json::array();
    std::set<std::string> seen;

    auto pushUnique = [&]( const std::string& aId )
    {
        if( !aId.empty() && seen.insert( aId ).second )
            out.push_back( aId );
    };

    for( const json& entry : parsed )
    {
        if( !entry.is_string() )
            continue;

        const std::string idStr = entry.get<std::string>();
        const KIID        kid( wxString::FromUTF8( idStr.c_str(), idStr.size() ) );

        if( board->ResolveItem( kid, /*aAllowNullptrReturn*/ true ) )
        {
            pushUnique( idStr );
            continue;
        }

        bool matched = false;
        for( FOOTPRINT* fp : board->Footprints() )
        {
            if( !fp )
                continue;

            const KIID_PATH& path = fp->GetPath();
            if( !path.empty() && path.back() == kid )
            {
                pushUnique( ToUtf8( fp->m_Uuid.AsString() ) );
                matched = true;
            }
        }

        if( !matched )
            pushUnique( idStr );
    }

    return out.dump();
}

inline std::string GetDrcMarkersJson( PCB_EDIT_FRAME* aFrame )
{
    if( !aFrame || !aFrame->GetBoard() )
        return "[]";

    BOARD*            board = aFrame->GetBoard();
    const std::string docPath = StripWorkRoot( ToUtf8( board->GetFileName() ) );
    json              out = json::array();

    for( PCB_MARKER* marker : board->Markers() )
    {
        if( !marker )
            continue;

        const std::shared_ptr<RC_ITEM> rc = marker->GetRCItem();
        std::string                    severity = "error";
        if( marker->IsTreatedAsExcluded() )
            severity = "exclusion";
        else if( marker->GetSeverity() == RPT_SEVERITY_WARNING )
            severity = "warning";

        std::string code;
        std::string message;
        json        itemIds = json::array();

        if( rc )
        {
            code = ToUtf8( rc->GetSettingsKey() );
            if( code.empty() )
                code = std::to_string( rc->GetErrorCode() );

            message = ToUtf8( rc->GetErrorMessage( true ) );

            for( const KIID& kid : rc->GetIDs() )
            {
                if( kid != niluuid )
                    itemIds.push_back( ToUtf8( kid.AsString() ) );
            }
        }

        const VECTOR2I pos = marker->GetPos();
        out.push_back( {
            { "id", ToUtf8( marker->m_Uuid.AsString() ) },
            { "kind", "drc" },
            { "severity", severity },
            { "code", code },
            { "message", message },
            { "documentPath", docPath },
            { "itemIds", std::move( itemIds ) },
            { "xMm", Round4( pos.x / PCB_IU_PER_MM ) },
            { "yMm", Round4( pos.y / PCB_IU_PER_MM ) },
        } );
    }

    return out.dump();
}

inline std::string RunPcbDrcAndGetMarkersJson( PCB_EDIT_FRAME* aFrame )
{
    if( !aFrame || !aFrame->GetBoard() || !aFrame->GetToolManager() )
        return "[]";

    DRC_TOOL* drcTool = aFrame->GetToolManager()->GetTool<DRC_TOOL>();
    if( !drcTool || !drcTool->GetDRCEngine() )
        return GetDrcMarkersJson( aFrame );

    BOARD*              board = aFrame->GetBoard();
    PCB_DRAW_PANEL_GAL* canvas = aFrame->GetCanvas();
    KIGFX::VIEW*        view = canvas ? canvas->GetView() : nullptr;

    board->RecordDRCExclusions();

    if( view )
    {
        for( PCB_MARKER* m : board->Markers() )
        {
            if( m )
                view->Remove( m );
        }
    }

    board->DeleteMARKERs( true, true );

    if( canvas )
        drcTool->GetDRCEngine()->SetDrawingSheet( canvas->GetDrawingSheet() );

    try
    {
        drcTool->GetDRCEngine()->InitEngine( aFrame->GetDesignRulesPath() );
    }
    catch( ... )
    {
    }

    WebNullProgressReporter reporter;
    drcTool->RunTests( &reporter, false, false, false );

    if( canvas )
        canvas->Refresh();

    return GetDrcMarkersJson( aFrame );
}

inline bool FocusPcbMarker( PCB_BASE_EDIT_FRAME* aFrame, double aXMm, double aYMm, const std::string& aItemIdsJson )
{
    if( !aFrame || !aFrame->GetCanvas() || !aFrame->GetCanvas()->GetView() )
        return false;

    PCB_DRAW_PANEL_GAL* canvas = aFrame->GetCanvas();
    KIGFX::VIEW*        view = canvas->GetView();
    const VECTOR2D      pos( pcbIUScale.mmToIU( aXMm ), pcbIUScale.mmToIU( aYMm ) );

    view->SetCenter( pos );
    if( KIGFX::VIEW_CONTROLS* vc = canvas->GetViewControls() )
        vc->SetCrossHairCursorPosition( pos, false );

    if( BOARD* board = aFrame->GetBoard() )
    {
        if( TOOL_MANAGER* tm = aFrame->GetToolManager() )
        {
            if( PCB_SELECTION_TOOL* selTool = tm->GetTool<PCB_SELECTION_TOOL>() )
            {
                EDA_ITEMS  items;
                const json parsed = json::parse( aItemIdsJson, nullptr, /*allow_exceptions*/ false );
                if( parsed.is_array() )
                {
                    for( const json& entry : parsed )
                    {
                        if( !entry.is_string() )
                            continue;

                        const std::string idStr = entry.get<std::string>();
                        const KIID        kid( wxString::FromUTF8( idStr.c_str(), idStr.size() ) );
                        if( BOARD_ITEM* item = board->ResolveItem( kid, /*aAllowNullptrReturn*/ true ) )
                            items.push_back( item );
                    }
                }

                selTool->ClearSelection( true );
                if( !items.empty() )
                    selTool->AddItemsToSel( &items, false );
            }
        }
    }

    canvas->Refresh();
    return true;
}

#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH

inline std::string GetSchAppearanceJson( SCH_BASE_FRAME* aFrame )
{
    if( !aFrame )
        return "";

    const bool           isSym = aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR );
    SCH_RENDER_SETTINGS* rs = aFrame->GetRenderSettings();
    json                 objects = json::array();

    if( isSym )
    {
        SYMBOL_EDITOR_SETTINGS* libCfg = aFrame->libeditconfig();
        const bool showPinTypes = libCfg ? libCfg->m_ShowPinElectricalType
                                         : ( rs ? rs->m_ShowPinsElectricalType : true );
        const bool showHiddenPins = libCfg ? libCfg->m_ShowHiddenPins
                                           : ( rs ? rs->m_ShowHiddenPins : true );
        const bool showHiddenFields = libCfg ? libCfg->m_ShowHiddenFields
                                             : ( rs ? rs->m_ShowHiddenFields : true );

        objects.push_back( { { "id", "grid" }, { "label", "Grid" }, { "visible", aFrame->IsGridVisible() } } );
        objects.push_back( { { "id", "pinTypes" }, { "label", "Pin Electrical Types" }, { "visible", showPinTypes } } );
        objects.push_back( { { "id", "hiddenPins" }, { "label", "Hidden Pins" }, { "visible", showHiddenPins } } );
        objects.push_back( { { "id", "hiddenFields" }, { "label", "Hidden Fields" }, { "visible", showHiddenFields } } );

        return json{
            { "editorKind", "sym" },
            { "supportsLayers", false },
            { "supportsOpacity", false },
            { "supportsNetsTab", false },
            { "layers", json::array() },
            { "objects", std::move( objects ) },
            { "nets", json::array() },
        }.dump();
    }

    EESCHEMA_SETTINGS* cfg = aFrame->eeconfig();
    const bool showHiddenPins = cfg ? cfg->m_Appearance.show_hidden_pins
                                    : ( rs ? rs->m_ShowHiddenPins : false );
    const bool showHiddenFields = cfg ? cfg->m_Appearance.show_hidden_fields
                                      : ( rs ? rs->m_ShowHiddenFields : false );
    const bool showDirectives = cfg ? cfg->m_Appearance.show_directive_labels : true;
    const bool showErcErr = cfg ? cfg->m_Appearance.show_erc_errors : true;
    const bool showErcWarn = cfg ? cfg->m_Appearance.show_erc_warnings : true;
    const bool showErcExcl = cfg ? cfg->m_Appearance.show_erc_exclusions : false;

    objects.push_back( { { "id", "grid" }, { "label", "Grid" }, { "visible", aFrame->IsGridVisible() } } );
    objects.push_back( { { "id", "hiddenPins" }, { "label", "Hidden Pins" }, { "visible", showHiddenPins } } );
    objects.push_back( { { "id", "hiddenFields" }, { "label", "Hidden Fields" }, { "visible", showHiddenFields } } );
    objects.push_back( { { "id", "directives" }, { "label", "Directive Labels" }, { "visible", showDirectives } } );
    objects.push_back( { { "id", "ercErrors" }, { "label", "ERC Errors" }, { "visible", showErcErr }, { "group", "ercMarkers" } } );
    objects.push_back( { { "id", "ercWarnings" }, { "label", "ERC Warnings" }, { "visible", showErcWarn }, { "group", "ercMarkers" } } );
    objects.push_back( { { "id", "ercExclusions" }, { "label", "ERC Exclusions" }, { "visible", showErcExcl }, { "group", "ercMarkers" } } );

    return json{
        { "editorKind", "sch" },
        { "supportsLayers", false },
        { "supportsOpacity", false },
        { "supportsNetsTab", true },
        { "layers", json::array() },
        { "objects", std::move( objects ) },
        { "nets", json::array() },
    }.dump();
}

inline bool IsValidSchObjectId( SCH_BASE_FRAME* aFrame, const std::string& aObjectId )
{
    if( !aFrame )
        return false;

    if( aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR ) )
    {
        return aObjectId == "grid" || aObjectId == "pinTypes" || aObjectId == "hiddenPins"
               || aObjectId == "hiddenFields";
    }

    return aObjectId == "grid" || aObjectId == "hiddenPins" || aObjectId == "hiddenFields"
           || aObjectId == "directives" || aObjectId == "ercErrors" || aObjectId == "ercWarnings"
           || aObjectId == "ercExclusions";
}

inline bool SetSchObjectVisible( SCH_BASE_FRAME* aFrame, const std::string& aObjectId, bool aVisible )
{
    if( !aFrame || !IsValidSchObjectId( aFrame, aObjectId ) )
        return false;

    SCH_DRAW_PANEL* canvas = aFrame->GetCanvas();
    KIGFX::VIEW*    view = canvas ? canvas->GetView() : nullptr;

    if( aObjectId == "grid" )
    {
        aFrame->SetGridVisibility( aVisible );
        if( view )
            view->MarkTargetDirty( KIGFX::TARGET_NONCACHED );
        if( canvas )
            canvas->Refresh();
        return true;
    }

    SCH_RENDER_SETTINGS* rs = aFrame->GetRenderSettings();

    if( aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR ) )
    {
        SYMBOL_EDITOR_SETTINGS* libCfg = aFrame->libeditconfig();
        if( aObjectId == "pinTypes" )
        {
            if( libCfg )
                libCfg->m_ShowPinElectricalType = aVisible;
            if( rs )
                rs->m_ShowPinsElectricalType = aVisible;
        }
        else if( aObjectId == "hiddenPins" )
        {
            if( libCfg )
                libCfg->m_ShowHiddenPins = aVisible;
            if( rs )
                rs->m_ShowHiddenPins = aVisible;
        }
        else if( aObjectId == "hiddenFields" )
        {
            if( libCfg )
                libCfg->m_ShowHiddenFields = aVisible;
            if( rs )
                rs->m_ShowHiddenFields = aVisible;
        }
        else
        {
            return false;
        }

        if( view )
            view->UpdateAllItems( KIGFX::REPAINT );
        if( canvas )
            canvas->Refresh();
        return true;
    }

    EESCHEMA_SETTINGS* cfg = aFrame->eeconfig();
    if( aObjectId == "hiddenPins" )
    {
        if( cfg )
            cfg->m_Appearance.show_hidden_pins = aVisible;
        if( rs )
            rs->m_ShowHiddenPins = aVisible;
        if( view )
            view->UpdateAllItems( KIGFX::REPAINT );
    }
    else if( aObjectId == "hiddenFields" )
    {
        if( cfg )
            cfg->m_Appearance.show_hidden_fields = aVisible;
        if( rs )
            rs->m_ShowHiddenFields = aVisible;
        if( view )
            view->UpdateAllItems( KIGFX::REPAINT );
    }
    else if( aObjectId == "directives" )
    {
        if( cfg )
            cfg->m_Appearance.show_directive_labels = aVisible;
        if( view )
            view->UpdateAllItems( KIGFX::REPAINT );
    }
    else if( aObjectId == "ercErrors" )
    {
        if( cfg )
            cfg->m_Appearance.show_erc_errors = aVisible;
        if( view )
            view->SetLayerVisible( LAYER_ERC_ERR, aVisible );
    }
    else if( aObjectId == "ercWarnings" )
    {
        if( cfg )
            cfg->m_Appearance.show_erc_warnings = aVisible;
        if( view )
            view->SetLayerVisible( LAYER_ERC_WARN, aVisible );
    }
    else if( aObjectId == "ercExclusions" )
    {
        if( cfg )
            cfg->m_Appearance.show_erc_exclusions = aVisible;
        if( view )
            view->SetLayerVisible( LAYER_ERC_EXCLUSION, aVisible );
    }
    else
    {
        return false;
    }

    if( canvas )
        canvas->Refresh();
    return true;
}

inline bool HighlightSchNet( SCH_EDIT_FRAME* aFrame, const std::string& aNetName )
{
    if( !aFrame )
        return false;

    aFrame->SetHighlightedConnection( wxString::FromUTF8( aNetName.c_str(), aNetName.size() ) );
    aFrame->UpdateNetHighlightStatus();

    if( TOOL_MANAGER* tm = aFrame->GetToolManager() )
        tm->RunAction( SCH_ACTIONS::updateNetHighlighting );

    if( SCH_DRAW_PANEL* canvas = aFrame->GetCanvas() )
        canvas->Refresh();

    return true;
}

inline std::string GetErcMarkersJson( SCH_EDIT_FRAME* aFrame )
{
    if( !aFrame )
        return "[]";

    SCHEMATIC&  sch = aFrame->Schematic();
    SCH_SCREENS screens( sch.Root() );
    json        out = json::array();

    for( size_t i = 0; i < screens.GetCount(); ++i )
    {
        SCH_SCREEN* screen = screens.GetScreen( static_cast<unsigned int>( i ) );
        if( !screen )
            continue;

        const std::string docPath = StripWorkRoot( ToUtf8( screen->GetFileName() ) );

        for( SCH_ITEM* item : screen->Items().OfType( SCH_MARKER_T ) )
        {
            SCH_MARKER*                    marker = static_cast<SCH_MARKER*>( item );
            const std::shared_ptr<RC_ITEM> rc = marker->GetRCItem();

            std::string severity = "error";
            if( marker->IsTreatedAsExcluded() )
                severity = "exclusion";
            else if( marker->GetSeverity() == RPT_SEVERITY_WARNING )
                severity = "warning";

            std::string code;
            std::string message;
            std::string instancePath;
            json        itemIds = json::array();

            if( rc )
            {
                code = ToUtf8( rc->GetSettingsKey() );
                if( code.empty() )
                    code = std::to_string( rc->GetErrorCode() );

                message = ToUtf8( rc->GetErrorMessage( true ) );

                for( const KIID& kid : rc->GetIDs() )
                {
                    if( kid != niluuid )
                        itemIds.push_back( ToUtf8( kid.AsString() ) );
                }

                if( ERC_ITEM* ercItem = dynamic_cast<ERC_ITEM*>( rc.get() ) )
                {
                    if( ercItem->IsSheetSpecific() )
                        instancePath = ToUtf8( ercItem->GetSpecificSheetPath().PathAsString() );
                    else if( ercItem->MainItemHasSheetPath() )
                        instancePath = ToUtf8( ercItem->GetMainItemSheetPath().PathAsString() );
                }
            }

            const VECTOR2I pos = marker->GetPos();
            json           m = {
                { "id", ToUtf8( marker->m_Uuid.AsString() ) },
                { "kind", "erc" },
                { "severity", severity },
                { "code", code },
                { "message", message },
                { "documentPath", docPath },
                { "itemIds", std::move( itemIds ) },
                { "xMm", Round4( pos.x / SCH_IU_PER_MM ) },
                { "yMm", Round4( pos.y / SCH_IU_PER_MM ) },
            };

            if( !instancePath.empty() )
                m["instancePath"] = instancePath;

            out.push_back( std::move( m ) );
        }
    }

    return out.dump();
}

inline std::string RunSchErcAndGetMarkersJson( SCH_EDIT_FRAME* aFrame )
{
    if( !aFrame )
        return "[]";

    SCHEMATIC&       sch = aFrame->Schematic();
    SCH_DRAW_PANEL*  canvas = aFrame->GetCanvas();
    KIGFX::SCH_VIEW* view = canvas ? canvas->GetView() : nullptr;

    sch.RecordERCExclusions();

    if( view && aFrame->GetScreen() )
    {
        for( SCH_ITEM* m : aFrame->GetScreen()->Items().OfType( SCH_MARKER_T ) )
        {
            if( m )
                view->Remove( m );
        }
    }

    SCH_SCREENS screens( sch.Root() );
    screens.DeleteAllMarkers( MARKER_BASE::MARKER_ERC, true );

    ERC_TESTER              tester( &sch, false );
    WebNullProgressReporter reporter;

    tester.RunTests( view ? view->GetDrawingSheet() : nullptr, aFrame,
                     aFrame->Kiway().KiFACE( KIWAY::FACE_CVPCB ), &aFrame->Prj(), &reporter );

    if( view && aFrame->GetScreen() )
    {
        for( SCH_ITEM* m : aFrame->GetScreen()->Items().OfType( SCH_MARKER_T ) )
        {
            if( m )
            {
                view->Remove( m );
                view->Add( m );
            }
        }
    }

    if( canvas )
        canvas->Refresh();

    return GetErcMarkersJson( aFrame );
}

inline bool FocusSchMarker( SCH_BASE_FRAME* aFrame,
                            double aXMm,
                            double aYMm,
                            const std::string& aItemIdsJson,
                            const std::string& aInstancePath,
                            bool* aSheetChangedOut = nullptr )
{
    if( aSheetChangedOut )
        *aSheetChangedOut = false;

    if( !aFrame || !aFrame->GetCanvas() || !aFrame->GetCanvas()->GetView() )
        return false;

    SCH_EDIT_FRAME* schFr = dynamic_cast<SCH_EDIT_FRAME*>( aFrame );

    if( schFr && !aInstancePath.empty() )
    {
        const wxString wanted = wxString::FromUTF8( aInstancePath.c_str(), aInstancePath.size() );
        SCH_SHEET_LIST list = schFr->Schematic().Hierarchy();
        auto           it = std::find_if( list.begin(), list.end(),
                                          [&]( const SCH_SHEET_PATH& p ) { return p.PathAsString() == wanted; } );

        if( it != list.end() && *it != schFr->GetCurrentSheet() )
        {
            SCH_SHEET_PATH target = *it;
            if( TOOL_MANAGER* tm = schFr->GetToolManager() )
            {
                tm->RunAction<SCH_SHEET_PATH*>( SCH_ACTIONS::changeSheet, &target );
                if( aSheetChangedOut )
                    *aSheetChangedOut = true;
            }
        }
    }

    SCH_DRAW_PANEL* canvas = aFrame->GetCanvas();
    KIGFX::VIEW*    view = canvas->GetView();
    const VECTOR2D  pos( schIUScale.mmToIU( aXMm ), schIUScale.mmToIU( aYMm ) );

    view->SetCenter( pos );
    if( KIGFX::VIEW_CONTROLS* vc = canvas->GetViewControls() )
        vc->SetCrossHairCursorPosition( pos, false );

    if( TOOL_MANAGER* tm = aFrame->GetToolManager() )
    {
        if( SCH_SELECTION_TOOL* selTool = tm->GetTool<SCH_SELECTION_TOOL>() )
        {
            EDA_ITEMS   items;
            SCH_SCREEN* screen = schFr ? schFr->GetCurrentSheet().LastScreen() : nullptr;
            if( !screen )
                screen = aFrame->GetScreen();

            const json parsed = json::parse( aItemIdsJson, nullptr, /*allow_exceptions*/ false );
            if( parsed.is_array() )
            {
                for( const json& entry : parsed )
                {
                    if( !entry.is_string() )
                        continue;

                    const std::string idStr = entry.get<std::string>();
                    const KIID        kid( wxString::FromUTF8( idStr.c_str(), idStr.size() ) );
                    SCH_ITEM*         found = nullptr;

                    if( schFr && schFr->GetCurrentSheet().LastScreen() == screen && screen )
                    {
                        found = schFr->GetCurrentSheet().ResolveItem( kid );
                    }
                    else if( screen )
                    {
                        for( SCH_ITEM* itItem : screen->Items() )
                        {
                            if( !itItem )
                                continue;

                            if( itItem->m_Uuid == kid )
                            {
                                found = itItem;
                                break;
                            }

                            itItem->RunOnChildren(
                                [&]( SCH_ITEM* aChild )
                                {
                                    if( !found && aChild && aChild->m_Uuid == kid )
                                        found = aChild;
                                },
                                RECURSE_MODE::NO_RECURSE );

                            if( found )
                                break;
                        }
                    }

                    if( found )
                        items.push_back( found );
                }
            }

            selTool->ClearSelection( true );
            if( !items.empty() )
                selTool->AddItemsToSel( &items, false );
        }
    }

    canvas->Refresh();
    return true;
}

#endif // KICAD_WEB_ENABLE_SCH

} // namespace kicad_web_appearance

#endif // KICAD_WEB_APPEARANCE_NETS_H
